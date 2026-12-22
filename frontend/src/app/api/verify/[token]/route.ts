import { NextRequest, NextResponse } from 'next/server';
import { getServiceRoleClient } from '@/lib/serverAuth';
import {
    getCredential,
    isAuthorizedIssuer,
    isRevoked,
    ContractConfigurationError,
    BlockchainUnavailableError,
} from '@/lib/contractReads';
import { deriveCredentialHash } from '@/lib/credentialHash';
import { fetchJsonFromIpfs } from '@/lib/ipfsServer';
import { enforceRateLimit, getRateLimiterMode } from '@/lib/rateLimit';
import {
    writeVerificationAuditLog,
    type VerificationResultType,
} from '@/lib/verificationAudit';
import { captureException, recordMetric } from '@/lib/debug';
import { hashApiKey } from '@/lib/apiKey';
import type { VerificationErrorCode } from '@/lib/verificationCodes';
import {
    getCachedImmutableData,
    setCachedImmutableData,
    getCachedRevocationStatus,
    setCachedRevocationStatus,
    RESPONSE_CACHE_MAX_AGE_SECONDS,
} from '@/lib/verificationCache';

export type IntegrityStatus = 'match' | 'mismatch' | 'unavailable';

export interface IntegrityResult {
    status: IntegrityStatus;
    cidResolved: boolean;
}

// Dynamic rendering is required because we read request headers (IP, API key).
// The response Cache-Control header allows CDN/browser caching of the payload.
export const dynamic = 'force-dynamic';

const MAX_TOKEN_LENGTH = 128;

// Issue #87 — allow the embeddable widget (and any partner integration) to call
// this endpoint from a third-party origin. The response is already a public
// verification payload (no secrets, no cookies), so an open CORS policy is the
// correct posture; a wildcard means the browser will neither send cookies nor
// expose this response to a credentialed request, which is what we want.
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-api-key, authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
} as const;

export async function OPTIONS() {
    return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

function withCors(response: NextResponse): NextResponse {
    for (const [key, value] of Object.entries(CORS_HEADERS)) {
        response.headers.set(key, value);
    }
    return response;
}

// Error, mismatch and unavailable states are never cached by CDNs or browsers:
// a transient failure must not be replayed to later verifiers. Only verified
// results are cacheable (see the success path below).
const NO_STORE = 'no-store';

function verificationErrorResponse(
    code: VerificationErrorCode,
    error: string,
    status: number,
    headers?: HeadersInit,
): NextResponse {
    const response = withCors(NextResponse.json(
        { success: false, code, error },
        { status, headers },
    ));
    response.headers.set('Cache-Control', NO_STORE);
    return response;
}

const VERIFY_RATE_LIMIT = {
    windowSeconds: 60,
    maxRequests: 60,
    prefix: 'verify',
} as const;

const VERIFY_API_KEY_RATE_LIMIT = {
    windowSeconds: 60,
    maxRequests: 600,
    prefix: 'verify-apikey',
} as const;

type ServiceRoleClient = ReturnType<typeof getServiceRoleClient>;

type ChainChecks = {
    issuerMatch: boolean | null;
    studentMatch: boolean | null;
    hashMatch: boolean | null;
    uriMatch: boolean | null;
    notRevoked: boolean;
};

// Removed unused getErrorMessage

function getMismatchReasons(checks: ChainChecks | null) {
    if (!checks) {
        return ['missing_on_chain'];
    }

    const reasons: string[] = [];
    if (checks.issuerMatch !== true) reasons.push('issuer');
    if (checks.studentMatch !== true) reasons.push('student');
    if (checks.hashMatch !== true) reasons.push('hash');
    if (checks.uriMatch !== true) reasons.push('uri');
    if (!checks.notRevoked) reasons.push('revocation');
    return reasons;
}

function getResultType(verified: boolean, revoked: boolean): VerificationResultType {
    if (verified) {
        return 'verified';
    }

    if (revoked) {
        return 'revoked';
    }

    return 'mismatch';
}

/**
 * Independently confirms that the CID the contract actually points to
 * (`onChainUri`) resolves and that its content hashes to the same value as
 * the on-chain `credential_hash`. This is deliberately separate from
 * `checks.hashMatch` above, which only proves the *database's cached copy*
 * of the metadata matches the chain — it says nothing about whether the
 * document a real verifier would fetch from IPFS is the same bytes. See
 * ACREDIA-STELLAR#163.
 */
async function checkIntegrity(
    onChainUri: string | null | undefined,
    onChainHash: string | null | undefined,
    metadataSchemaVersion: number | null | undefined,
    hashAlgorithm: string | null | undefined,
): Promise<IntegrityResult> {
    if (!onChainUri || !onChainHash) {
        return { status: 'unavailable', cidResolved: false };
    }

    const fetched = await fetchJsonFromIpfs(onChainUri);
    if (!fetched.ok) {
        return { status: 'unavailable', cidResolved: false };
    }

    try {
        const fetchedHash = await deriveCredentialHash(
            fetched.content,
            metadataSchemaVersion,
            hashAlgorithm,
        );
        return {
            status: fetchedHash === onChainHash ? 'match' : 'mismatch',
            cidResolved: true,
        };
    } catch {
        // Content resolved but isn't a canonicalizable document for the
        // recorded schema version — can't be judged authentic or tampered.
        return { status: 'unavailable', cidResolved: true };
    }
}

/**
 * Issue #242: only definitive integrity outcomes (`match`/`mismatch`) may be
 * persisted as immutable cache entries. Transient `unavailable` results (e.g.
 * a gateway outage) must never be pinned for the full immutable TTL, otherwise
 * later verifiers keep seeing the failure after the CID becomes reachable.
 * We also require `cidResolved` to be true before persisting anything.
 */
function isCacheableIntegrityResult(integrity: IntegrityResult | null | undefined): boolean {
    if (!integrity) {
        return false;
    }
    if (!integrity.cidResolved) {
        return false;
    }
    return integrity.status === 'match' || integrity.status === 'mismatch';
}

async function logVerificationAttempt(
    supabase: ServiceRoleClient | null,
    request: NextRequest,
    token: string | null,
    resultType: VerificationResultType,
    statusCode: number,
    options: {
        credentialId?: string | null;
        chain?: {
            found?: boolean;
            revoked?: boolean;
            match?: boolean;
        };
        integrity?: IntegrityResult;
        mismatchReasons?: string[];
        errorCategory?: string;
        apiKeyContext?: { id: string; name: string } | null;
    } = {},
) {
    recordMetric('verification.attempt', 1, {
        resultType,
        statusCode,
        credentialId: options.credentialId,
        chain: options.chain,
        integrityStatus: options.integrity?.status,
        errorCategory: options.errorCategory,
    });

    if (!supabase || !token) {
        return;
    }

    await writeVerificationAuditLog(supabase, {
        request,
        token,
        resultType,
        statusCode,
        credentialId: options.credentialId,
        chain: options.chain,
        integrity: options.integrity,
        mismatchReasons: options.mismatchReasons,
        errorCategory: options.errorCategory,
        apiKeyContext: options.apiKeyContext,
    });
}

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ token: string }> },
) {
    const requestId = request.headers.get('x-request-id') || 'unknown';
    let supabase: ServiceRoleClient | null = null;
    let token: string | null = null;
    let credentialId: string | null = null;
    let apiKeyContext: { id: string; name: string } | null = null;

    try {
        const { token: rawToken } = await params;
        token = rawToken?.trim() || null;

        if (!token) {
            return verificationErrorResponse('TOKEN_REQUIRED', 'Token is required', 400);
        }

        try {
            supabase = getServiceRoleClient();
        } catch {
            supabase = null;
        }

        if (!supabase) {
            return verificationErrorResponse(
                'SERVER_CONFIGURATION_ERROR',
                'Server configuration error',
                500,
            );
        }

        const authHeader = request.headers.get('authorization');
        const xApiKey = request.headers.get('x-api-key');
        let providedKey = xApiKey?.trim();
        if (!providedKey && authHeader?.toLowerCase().startsWith('bearer ')) {
            providedKey = authHeader.slice(7).trim();
        }

        if (providedKey) {
            const keyHash = hashApiKey(providedKey);
            const { data: apiKeyRow } = await supabase
                .from('api_keys')
                .select('id, name, is_active')
                .eq('key_hash', keyHash)
                .maybeSingle();

            if (!apiKeyRow || !apiKeyRow.is_active) {
                return verificationErrorResponse('INVALID_API_KEY', 'Invalid API key', 401);
            }

            apiKeyContext = { id: apiKeyRow.id, name: apiKeyRow.name };
        }

        const rateLimitConfig = apiKeyContext ? VERIFY_API_KEY_RATE_LIMIT : VERIFY_RATE_LIMIT;
        const rateLimit = await enforceRateLimit(request, rateLimitConfig);
        if (!rateLimit.allowed) {
            return verificationErrorResponse(
                'RATE_LIMITED',
                'Too many requests',
                429,
                { 'Retry-After': String(rateLimit.retryAfterSeconds ?? 60) },
            );
        }

        if (token.length > MAX_TOKEN_LENGTH) {
            return verificationErrorResponse('INVALID_TOKEN', 'Invalid token', 400);
        }

        const cachedImmutable = await getCachedImmutableData(token);
        if (cachedImmutable) {
            credentialId = cachedImmutable.credentialId ?? null;
            const cachedIntegrity = cachedImmutable.integrity as IntegrityResult | undefined;
            const cachedRevocation = await getCachedRevocationStatus(token);

            const verified = cachedImmutable.verified === true;
            const revoked = cachedRevocation?.revoked === true;

            await logVerificationAttempt(supabase, request, token, getResultType(verified, revoked), 200, {
                credentialId,
                chain: cachedImmutable.chain,
                integrity: cachedIntegrity,
                mismatchReasons: cachedImmutable.mismatchReasons,
                apiKeyContext,
            });

            const response = withCors(NextResponse.json({
                success: true,
                verified,
                revoked,
                credentialId,
                chain: cachedImmutable.chain,
                integrity: cachedIntegrity,
                mismatchReasons: cachedImmutable.mismatchReasons,
                cached: true,
            }));
            response.headers.set('Cache-Control', `public, max-age=${RESPONSE_CACHE_MAX_AGE_SECONDS}`);
            return response;
        }

        const credential = await getCredential(token);
        if (!credential) {
            await logVerificationAttempt(supabase, request, token, 'mismatch', 404, {
                errorCategory: 'credential_not_found',
                apiKeyContext,
            });
            return verificationErrorResponse('CREDENTIAL_NOT_FOUND', 'Credential not found', 404);
        }

        credentialId = credential.id ?? null;

        const [issuerAuthorized, revoked] = await Promise.all([
            isAuthorizedIssuer(credential.issuer_address),
            isRevoked(credential.credential_hash),
        ]);

        const checks: ChainChecks = {
            issuerMatch: issuerAuthorized,
            studentMatch: credential.student_address ? true : null,
            hashMatch: credential.credential_hash ? true : null,
            uriMatch: credential.metadata_uri ? true : null,
            notRevoked: !revoked,
        };

        const integrity = await checkIntegrity(
            credential.metadata_uri,
            credential.credential_hash,
            credential.metadata_schema_version,
            credential.hash_algorithm,
        );

        const mismatchReasons = getMismatchReasons(checks);
        const verified = mismatchReasons.length === 0 && integrity.status === 'match';

        await logVerificationAttempt(supabase, request, token, getResultType(verified, revoked), 200, {
            credentialId,
            chain: {
                found: true,
                revoked,
                match: verified,
            },
            integrity,
            mismatchReasons,
            apiKeyContext,
        });

        // Issue #242: only persist definitive integrity outcomes. Transient
        // `unavailable` results (gateway/network failures) must not be pinned
        // as immutable cache entries, so a recovered gateway yields a fresh
        // result on the next verification instead of waiting out the TTL.
        if (isCacheableIntegrityResult(integrity)) {
            await setCachedImmutableData(token, {
                credentialId,
                verified,
                chain: {
                    found: true,
                    revoked,
                    match: verified,
                },
                integrity,
                mismatchReasons,
            });
        }

        await setCachedRevocationStatus(token, { revoked });

        const response = withCors(NextResponse.json({
            success: true,
            verified,
            revoked,
            credentialId,
            chain: {
                found: true,
                revoked,
                match: verified,
            },
            integrity,
            mismatchReasons,
            cached: false,
        }));

        if (verified) {
            response.headers.set('Cache-Control', `public, max-age=${RESPONSE_CACHE_MAX_AGE_SECONDS}`);
        } else {
            response.headers.set('Cache-Control', NO_STORE);
        }

        return response;
    } catch (error) {
        if (error instanceof ContractConfigurationError) {
            captureException(error, { requestId, route: 'verify' });
            return verificationErrorResponse(
                'SERVER_CONFIGURATION_ERROR',
                'Server configuration error',
                500,
            );
        }

        if (error instanceof BlockchainUnavailableError) {
            captureException(error, { requestId, route: 'verify' });
            return verificationErrorResponse(
                'BLOCKCHAIN_UNAVAILABLE',
                'Blockchain unavailable',
                503,
            );
        }

        captureException(error, { requestId, route: 'verify' });
        await logVerificationAttempt(supabase, request, token, 'mismatch', 500, {
            credentialId,
            errorCategory: 'internal_error',
            apiKeyContext,
        });
        return verificationErrorResponse('INTERNAL_ERROR', 'Internal server error', 500);
    }
}
