import { describe, expect, it, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
    requireAdminRequest: vi.fn(),
    enforceRateLimit: vi.fn().mockResolvedValue(null),
    getServiceRoleClient: vi.fn(),
    captureException: vi.fn(),
    structuredLog: vi.fn(),
}));

vi.mock('@/lib/serverAuth', () => ({
    requireAdminRequest: mocks.requireAdminRequest,
    getServiceRoleClient: mocks.getServiceRoleClient,
}));

vi.mock('@/lib/rateLimit', () => ({
    enforceRateLimit: mocks.enforceRateLimit,
}));

vi.mock('@/lib/debug', () => ({
    captureException: mocks.captureException,
    structuredLog: mocks.structuredLog,
}));

import { GET } from '@/app/api/admin/institutions/[id]/route';

function makeReq(id = '11111111-1111-4111-8111-111111111111') {
    return new NextRequest(`http://localhost/api/admin/institutions/${id}`, { method: 'GET' });
}

function makeSupabase(credentials: Array<Record<string, unknown>>) {
    const institution = {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'Test U',
        email: 'test@u.edu',
        wallet_address: 'GABC',
        verified: true,
        status: 'approved',
        authorization_tx_hash: null,
        auth_user_id: 'auth-1',
        created_at: '2026-01-01T00:00:00Z',
    };

    return {
        from: vi.fn((table: string) => {
            if (table === 'institutions') {
                return {
                    select: vi.fn(() => ({
                        eq: vi.fn(() => ({
                            maybeSingle: vi.fn().mockResolvedValue({ data: institution, error: null }),
                        })),
                    })),
                };
            }
            if (table === 'profiles') {
                return {
                    select: vi.fn(() => ({
                        eq: vi.fn(() => ({
                            maybeSingle: vi.fn().mockResolvedValue({ data: { email: 'poc@u.edu', full_name: 'POC' }, error: null }),
                        })),
                    })),
                };
            }
            if (table === 'institution_audit_logs') {
                return {
                    select: vi.fn(() => ({
                        eq: vi.fn(() => ({
                            order: vi.fn(() => ({
                                limit: vi.fn().mockResolvedValue({ data: [], error: null }),
                            })),
                        })),
                    })),
                };
            }
            if (table === 'credentials') {
                // This builder handles both the list query and the count queries.
                const builder: any = {
                    select: vi.fn((_cols: string, opts?: { count?: string; head?: boolean }) => {
                        const isCount = opts?.count === 'exact' && opts?.head === true;
                        const state = { revokedFilter: false };
                        const chain: any = {
                            eq: vi.fn((col: string, val: unknown) => {
                                if (col === 'revoked') state.revokedFilter = true;
                                return chain;
                            }),
                            order: vi.fn(() => chain),
                            limit: vi.fn(async () => ({ data: credentials, error: null })),
                        };
                        // For count queries, the terminal call is the second/third eq which returns a promise.
                        // But our route calls: .select(...).eq('institution_id',..).eq('revoked',false) for active count
                        // and .select(...).eq('institution_id',..) for total count
                        // So we need eq to be awaitable in count cases.
                        const makeAwaitable = () => {
                            const p = Promise.resolve({
                                data: isCount ? null : credentials,
                                error: null,
                                count: isCount ? (state.revokedFilter ? credentials.filter(c => !c.revoked).length : credentials.length) : undefined,
                            });
                            // attach chain methods too
                            (p as any).eq = (col: string, val: unknown) => {
                                if (col === 'revoked') state.revokedFilter = true;
                                return makeAwaitable();
                            };
                            (p as any).order = vi.fn(() => chain);
                            (p as any).limit = vi.fn(async () => ({ data: credentials, error: null }));
                            return p;
                        };
                        // For list query: select().eq().order().limit() -> resolves
                        // For count query: select(...).eq() or .eq().eq() -> resolves
                        // Return an object that supports both patterns.
                        const result: any = {};
                        result.eq = vi.fn((col: string, val: unknown) => {
                            if (col === 'revoked') state.revokedFilter = true;
                            if (isCount) return makeAwaitable();
                            return chain;
                        });
                        return result;
                    }),
                };
                return builder;
            }
            throw new Error(`Unexpected table ${table}`);
        }),
    };
}

describe('GET /api/admin/institutions/[id] (issue #261)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.requireAdminRequest.mockResolvedValue({ ok: true, admin: { userId: 'admin-1' } });
        mocks.enforceRateLimit.mockResolvedValue(null);
    });

    it('reads degree from credentialData.degree (current metadata shape) with legacy fallback', async () => {
        const credentials = [
            {
                id: 'c1',
                token_id: 'tok-1',
                student_wallet_address: 'G1',
                issued_at: '2026-01-01T00:00:00Z',
                revoked: false,
                revoked_at: null,
                metadata: { credentialData: { degree: 'BSc Computer Science', studentName: 'A' } },
            },
            {
                id: 'c2',
                token_id: 'tok-2',
                student_wallet_address: 'G2',
                issued_at: '2026-01-02T00:00:00Z',
                revoked: false,
                revoked_at: null,
                metadata: { degree: 'Legacy Degree' }, // legacy flat shape
            },
            {
                id: 'c3',
                token_id: 'tok-3',
                student_wallet_address: 'G3',
                issued_at: '2026-01-03T00:00:00Z',
                revoked: false,
                revoked_at: null,
                metadata: null,
            },
        ];

        mocks.getServiceRoleClient.mockReturnValue(makeSupabase(credentials));

        const res = await GET(makeReq(), { params: Promise.resolve({ id: '11111111-1111-4111-8111-111111111111' }) });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.credentials).toHaveLength(3);
        expect(body.credentials[0].degree).toBe('BSc Computer Science');
        expect(body.credentials[1].degree).toBe('Legacy Degree');
        expect(body.credentials[2].degree).toBeNull();
    });
});
