import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getServiceRoleClient, requireAdminRequest } from '@/lib/serverAuth';
import { enforceRateLimit } from '@/lib/rateLimit';
import { structuredLog, captureException } from '@/lib/debug';
import { isValidStellarAddress } from '@/lib/contracts';

export const dynamic = 'force-dynamic';

const ADMIN_INSTITUTIONS_RATE_LIMIT = {
    windowSeconds: 60,
    maxRequests: 60,
    prefix: 'admin-institutions',
} as const;

export interface AdminInstitution {
    id: string;
    name: string;
    email: string;
    walletAddress: string | null;
    verified: boolean;
    status: string;
    authorizationTxHash: string | null;
    createdAt: string | null;
    credentialCount: number;
    activeCredentialCount: number;
    /** invited -> active -> wallet_authorized, so half-finished onboarding is visible. */
    onboardingState: OnboardingState;
    invitedAt: string | null;
    inviteExpiresAt: string | null;
    inviteAcceptedAt: string | null;
}

export type OnboardingState = 'invited' | 'invite_expired' | 'active' | 'wallet_authorized';

/**
 * Derives how far an institution has progressed through onboarding.
 *
 * Wallet authorization is the last step and is proven by the on-chain
 * transaction hash — an institution is only "authorized" once the contract
 * owner has actually signed for it.
 */
export function deriveOnboardingState(institution: {
    authorization_tx_hash?: string | null;
    invite_accepted_at?: string | null;
    invite_expires_at?: string | null;
}): OnboardingState {
    if (institution.authorization_tx_hash) {
        return 'wallet_authorized';
    }

    if (institution.invite_accepted_at) {
        return 'active';
    }

    const expiresAt = institution.invite_expires_at
        ? new Date(institution.invite_expires_at).getTime()
        : null;

    if (expiresAt && Number.isFinite(expiresAt) && expiresAt < Date.now()) {
        return 'invite_expired';
    }

    return 'invited';
}

/**
 * Lists every registered institution for the admin console.
 *
 * Credential totals are aggregated in one pass over the credentials index
 * rather than one query per institution, so the response cost stays flat as the
 * number of institutions grows.
 */
export async function GET(request: NextRequest) {
    const requestId = request.headers.get('x-request-id') || 'unknown';

    try {
        const rateLimitResponse = await enforceRateLimit(request, ADMIN_INSTITUTIONS_RATE_LIMIT);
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

        const supabase = getServiceRoleClient();

        const { data: institutions, error: institutionsError } = await supabase
            .from('institutions')
            .select(
                'id, name, email, wallet_address, verified, status, authorization_tx_hash, created_at, invited_at, invite_expires_at, invite_accepted_at',
            )
            .order('created_at', { ascending: false });

        if (institutionsError) {
            structuredLog('ERROR', 'Error fetching institutions', requestId, {
                error: institutionsError,
            });
            return NextResponse.json(
                { success: false, error: 'Failed to load institutions' },
                { status: 500 },
            );
        }

        const { data: credentials, error: credentialsError } = await supabase
            .from('credentials')
            .select('institution_id, revoked');

        if (credentialsError) {
            structuredLog('ERROR', 'Error fetching credential counts', requestId, {
                error: credentialsError,
            });
        }

        const totals = new Map<string, { total: number; active: number }>();
        for (const credential of credentials ?? []) {
            const key = credential.institution_id;
            if (!key) continue;
            const entry = totals.get(key) ?? { total: 0, active: 0 };
            entry.total += 1;
            if (!credential.revoked) {
                entry.active += 1;
            }
            totals.set(key, entry);
        }

        const payload: AdminInstitution[] = (institutions ?? []).map((institution) => {
            const counts = totals.get(institution.id) ?? { total: 0, active: 0 };
            return {
                id: institution.id,
                name: institution.name,
                email: institution.email,
                walletAddress: institution.wallet_address ?? null,
                verified: Boolean(institution.verified),
                status: institution.status ?? 'pending',
                authorizationTxHash: institution.authorization_tx_hash ?? null,
                createdAt: institution.created_at ?? null,
                credentialCount: counts.total,
                activeCredentialCount: counts.active,
                onboardingState: deriveOnboardingState(institution),
                invitedAt: institution.invited_at ?? null,
                inviteExpiresAt: institution.invite_expires_at ?? null,
                inviteAcceptedAt: institution.invite_accepted_at ?? null,
            };
        });

        return NextResponse.json({ success: true, institutions: payload });
    } catch (error) {
        captureException(error, { context: 'adminInstitutions' });
        return NextResponse.json(
            { success: false, error: 'Failed to load institutions' },
            { status: 500 },
        );
    }
}

const ADMIN_CREATE_INSTITUTION_RATE_LIMIT = {
    windowSeconds: 60,
    maxRequests: 10,
    prefix: 'admin-create-institution',
} as const;

/**
 * Invite links are valid for a week — long enough for a POC who is on leave,
 * short enough that a leaked link does not stay useful.
 */
const INVITE_TTL_DAYS = 7;

const createInstitutionSchema = z.object({
    name: z.string().trim().min(2, 'Institution name must be at least 2 characters').max(200),
    pocName: z.string().trim().min(2, 'POC name must be at least 2 characters').max(100),
    pocEmail: z.string().trim().email('Invalid POC email address').max(254),
    walletAddress: z
        .string()
        .trim()
        .refine(isValidStellarAddress, 'Not a valid Stellar public key (expected G…)'),
    country: z.string().trim().max(100).optional(),
    accreditationRef: z.string().trim().max(200).optional(),
    internalNotes: z.string().trim().max(1000).optional(),
});

/**
 * Provisions a new institution from the admin console.
 *
 * Creates the institution row as `pending`, provisions the POC's auth user with
 * **no password**, links the two through `institution_users`, and returns a
 * single-use invite link the admin can copy. The POC sets their own password on
 * first use, so no Acredia staff member ever knows it.
 *
 * Deliberately does **not** authorize the wallet on-chain — that stays a
 * separate, owner-signed step in `/admin/authorize`.
 */
export async function POST(request: NextRequest) {
    const requestId = request.headers.get('x-request-id') || 'unknown';

    try {
        const rateLimitResponse = await enforceRateLimit(
            request,
            ADMIN_CREATE_INSTITUTION_RATE_LIMIT,
        );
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

        const body = await request.json().catch(() => ({}));
        const parsed = createInstitutionSchema.safeParse(body);

        if (!parsed.success) {
            return NextResponse.json(
                {
                    success: false,
                    error: 'Invalid institution payload',
                    details: parsed.error.flatten().fieldErrors,
                },
                { status: 400 },
            );
        }

        const { name, pocName, pocEmail, walletAddress, country, accreditationRef, internalNotes } =
            parsed.data;

        const supabase = getServiceRoleClient();

        // Track every resource created during provisioning so a later failure can
        // be compensated and retries do not collide with a half-created record.
        let createdAuthUserId: string | null = null;
        let createdInstitutionId: string | null = null;
        let createdMembershipId: string | null = null;

        const rollback = async () => {
            if (createdMembershipId) {
                const { error } = await supabase
                    .from('institution_users')
                    .delete()
                    .eq('id', createdMembershipId);
                if (error) {
                    structuredLog('ERROR', 'Rollback failed deleting membership', requestId, {
                        error,
                        membershipId: createdMembershipId,
                    });
                }
            }

            if (createdInstitutionId) {
                const { error } = await supabase
                    .from('institutions')
                    .delete()
                    .eq('id', createdInstitutionId);
                if (error) {
                    structuredLog('ERROR', 'Rollback failed deleting institution', requestId, {
                        error,
                        institutionId: createdInstitutionId,
                    });
                }
            }

            if (createdAuthUserId) {
                const { error: profileError } = await supabase
                    .from('profiles')
                    .delete()
                    .eq('id', createdAuthUserId);
                if (profileError) {
                    structuredLog('ERROR', 'Rollback failed deleting profile', requestId, {
                        error: profileError,
                        userId: createdAuthUserId,
                    });
                }

                const { error: authError } = await supabase.auth.admin.deleteUser(
                    createdAuthUserId,
                );
                if (authError) {
                    structuredLog('ERROR', 'Rollback failed deleting auth user', requestId, {
                        error: authError,
                        userId: createdAuthUserId,
                    });
                }
            }
        };

        const failProvisioning = async (message: string, error: unknown) => {
            structuredLog('ERROR', message, requestId, { error });
            await rollback();
            return NextResponse.json(
                {
                    success: false,
                    error: 'Failed to provision institution. No changes were kept; please retry.',
                },
                { status: 500 },
            );
        };

        // 1. Create the auth user first (no password — POC sets it via invite).
        const { data: authUserData, error: authUserError } = await supabase.auth.admin.createUser({
            email: pocEmail,
            email_confirm: true,
            user_metadata: { full_name: pocName, role: 'institution' },
        });

        if (authUserError || !authUserData?.user) {
            return await failProvisioning('Error creating auth user', authUserError);
        }
        createdAuthUserId = authUserData.user.id;

        // 2. Upsert the profile row for the new auth user.
        const { error: profileError } = await supabase.from('profiles').upsert({
            id: createdAuthUserId,
            email: pocEmail,
            full_name: pocName,
            role: 'institution',
        });

        if (profileError) {
            return await failProvisioning('Error upserting profile', profileError);
        }

        // 3. Insert the institution row.
        const inviteExpiresAt = new Date(
            Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000,
        ).toISOString();

        const { data: institutionData, error: institutionError } = await supabase
            .from('institutions')
            .insert({
                name,
                email: pocEmail,
                wallet_address: walletAddress,
                country: country ?? null,
                accreditation_ref: accreditationRef ?? null,
                internal_notes: internalNotes ?? null,
                status: 'pending',
                verified: false,
                invited_at: new Date().toISOString(),
                invite_expires_at: inviteExpiresAt,
            })
            .select('id')
            .single();

        if (institutionError || !institutionData?.id) {
            return await failProvisioning('Error inserting institution', institutionError);
        }
        createdInstitutionId = institutionData.id;

        // 4. Link the POC to the institution via institution_users.
        const { data: membershipData, error: membershipError } = await supabase
            .from('institution_users')
            .insert({
                institution_id: createdInstitutionId,
                user_id: createdAuthUserId,
                role: 'poc',
            })
            .select('id')
            .single();

        if (membershipError || !membershipData?.id) {
            return await failProvisioning('Error linking institution membership', membershipError);
        }
        createdMembershipId = membershipData.id;

        // 5. Generate a single-use invite link for the POC to set their password.
        const { data: linkData, error: linkError } = await supabase.auth.admin.generateLink({
            type: 'invite',
            email: pocEmail,
        });

        if (linkError || !linkData?.properties?.action_link) {
            return await failProvisioning('Error generating invite link', linkError);
        }

        return NextResponse.json({
            success: true,
            institution: {
                id: createdInstitutionId,
                name,
                email: pocEmail,
                walletAddress,
                status: 'pending',
                onboardingState: 'invited',
                inviteExpiresAt,
            },
            inviteLink: linkData.properties.action_link,
        });
    } catch (error) {
        captureException(error, { context: 'adminCreateInstitution' });
        return NextResponse.json(
            { success: false, error: 'Failed to provision institution' },
            { status: 500 },
        );
    }
}
