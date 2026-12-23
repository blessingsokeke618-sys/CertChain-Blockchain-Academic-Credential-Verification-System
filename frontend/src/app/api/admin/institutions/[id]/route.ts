import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient, requireAdminRequest } from '@/lib/serverAuth';
import { enforceRateLimit } from '@/lib/rateLimit';
import { structuredLog, captureException } from '@/lib/debug';

export const dynamic = 'force-dynamic';

const ADMIN_INSTITUTION_RATE_LIMIT = {
    windowSeconds: 60,
    maxRequests: 60,
    prefix: 'admin-institution',
} as const;

const idSchema = z.string().uuid();

const CREDENTIAL_PAGE_SIZE = 50;

/**
 * Returns one institution plus its most recent credentials, for the admin
 * institution detail page.
 */
export async function GET(
    request: NextRequest,
    context: { params: Promise<{ id: string }> },
) {
    const requestId = request.headers.get('x-request-id') || 'unknown';

    try {
        const rateLimitResponse = await enforceRateLimit(request, ADMIN_INSTITUTION_RATE_LIMIT);
        if (rateLimitResponse) {
            return rateLimitResponse;
        }

        const adminCheck = await requireAdminRequest(request);
        if (!adminCheck.ok) {
            return NextResponse.json(
                { success: false, error: adminCheck.error },
                { status: adminCheck.status },
            );
        }

        const { id } = await context.params;
        const parsedId = idSchema.safeParse(id);

        if (!parsedId.success) {
            return NextResponse.json(
                { success: false, error: 'Invalid institution id' },
                { status: 400 },
            );
        }

        const supabase = getServiceRoleClient();

        const { data: institution, error: institutionError } = await supabase
            .from('institutions')
            .select(
                'id, name, email, wallet_address, verified, status, authorization_tx_hash, auth_user_id, created_at',
            )
            .eq('id', parsedId.data)
            .maybeSingle();

        if (institutionError) {
            structuredLog('ERROR', 'Error fetching institution', requestId, {
                error: institutionError,
            });
            return NextResponse.json(
                { success: false, error: 'Failed to load institution' },
                { status: 500 },
            );
        }

        if (!institution) {
            return NextResponse.json(
                { success: false, error: 'Institution not found' },
                { status: 404 },
            );
        }

        // Fetch POC profile if auth_user_id exists
        let pocProfile: {
            id: string;
            fullName: string | null;
            email: string | null;
            isActive: boolean;
            deactivatedAt: string | null;
            deactivatedReason: string | null;
        } | null = null;

        if (institution.auth_user_id) {
            const { data: profile } = await supabase
                .from('profiles')
                .select('id, full_name, email, is_active, deactivated_at, deactivated_reason')
                .eq('id', institution.auth_user_id)
                .maybeSingle();

            if (profile) {
                pocProfile = {
                    id: profile.id,
                    fullName: profile.full_name ?? null,
                    email: profile.email ?? institution.email,
                    isActive: profile.is_active !== false,
                    deactivatedAt: profile.deactivated_at ?? null,
                    deactivatedReason: profile.deactivated_reason ?? null,
                };
            }
        }

        // Fetch admin audit logs for this institution
        const { data: auditLogs, error: auditLogsError } = await supabase
            .from('admin_audit_logs')
            .select(
                'id, action, actor_admin_id, requester_email, previous_poc_email, new_poc_email, details, created_at',
            )
            .eq('target_institution_id', parsedId.data)
            .order('created_at', { ascending: false })
            .limit(20);

        if (auditLogsError) {
            structuredLog('WARN', 'Error fetching audit logs for institution', requestId, {
                error: auditLogsError,
            });
        }

        const { data: credentials, error: credentialsError } = await supabase
            .from('credentials')
            .select('id, token_id, student_wallet_address, issued_at, revoked, revoked_at, metadata')
            .eq('institution_id', parsedId.data)
            .order('issued_at', { ascending: false })
            .limit(CREDENTIAL_PAGE_SIZE);

        if (credentialsError) {
            structuredLog('ERROR', 'Error fetching institution credentials', requestId, {
                error: credentialsError,
            });
        }

        // Fetch exact credential counts separately so the capped preview page
        // does not undercount institutions with more rows than CREDENTIAL_PAGE_SIZE.
        const { count: totalCredentialCount, error: totalCountError } = await supabase
            .from('credentials')
            .select('id', { count: 'exact', head: true })
            .eq('institution_id', parsedId.data);

        if (totalCountError) {
            structuredLog('ERROR', 'Error counting institution credentials', requestId, {
                error: totalCountError,
            });
        }

        const { count: activeCredentialCount, error: activeCountError } = await supabase
            .from('credentials')
            .select('id', { count: 'exact', head: true })
            .eq('institution_id', parsedId.data)
            .eq('revoked', false);

        if (activeCountError) {
            structuredLog('ERROR', 'Error counting active institution credentials', requestId, {
                error: activeCountError,
            });
        }

        const rows = credentials ?? [];
        const credentialCount = totalCredentialCount ?? rows.length;
        const activeCount =
            activeCredentialCount ?? rows.filter((row) => !row.revoked).length;
        const hasMoreCredentials = credentialCount > rows.length;

        return NextResponse.json({
            success: true,
            institution: {
                id: institution.id,
                name: institution.name,
                email: institution.email,
                walletAddress: institution.wallet_address ?? null,
                verified: Boolean(institution.verified),
                status: institution.status ?? 'pending',
                authorizationTxHash: institution.authorization_tx_hash ?? null,
                createdAt: institution.created_at ?? null,
                credentialCount,
                activeCredentialCount: activeCount,
                poc: pocProfile,
            },
            auditLogs: (auditLogs ?? []).map((log) => ({
                id: log.id,
                action: log.action,
                actorAdminId: log.actor_admin_id ?? null,
                requesterEmail: log.requester_email ?? null,
                previousPocEmail: log.previous_poc_email ?? null,
                newPocEmail: log.new_poc_email ?? null,
                details: log.details ?? {},
                createdAt: log.created_at ?? null,
            })),
            credentials: rows.map((row) => {
                const meta = row.metadata as Record<string, unknown> | null;
                const credentialData = meta?.credentialData as Record<string, unknown> | null;
                const degree = credentialData?.degree ?? meta?.degree;
                return {
                    id: row.id,
                    tokenId: row.token_id,
                    studentWalletAddress: row.student_wallet_address ?? null,
                    issuedAt: row.issued_at ?? null,
                    revoked: Boolean(row.revoked),
                    revokedAt: row.revoked_at ?? null,
                    degree: degree?.toString() ?? null,
                };
            }),
            ...(hasMoreCredentials
                ? {
                      pagination: {
                          total: credentialCount,
                          limit: CREDENTIAL_PAGE_SIZE,
                          returned: rows.length,
                          hasMore: true,
                      },
                  }
                : {}),
        });
    } catch (error) {
        captureException(error, { context: 'adminInstitutionDetail' });
        return NextResponse.json(
            { success: false, error: 'Failed to load institution' },
            { status: 500 },
        );
    }
}
