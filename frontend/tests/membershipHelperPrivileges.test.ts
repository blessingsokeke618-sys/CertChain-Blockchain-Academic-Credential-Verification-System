import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function readSql(...segments: string[]) {
    return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

describe('membership helper function privileges (issue #272)', () => {
    const migration = readSql(
        'supabase',
        'migrations',
        '20261221000000_revoke_public_execute_membership_helpers.sql',
    );

    it('revokes PUBLIC execute on user_institution_ids and grants authenticated', () => {
        expect(migration).toContain(
            'REVOKE ALL ON FUNCTION public.user_institution_ids(UUID) FROM PUBLIC;',
        );
        expect(migration).toContain(
            'GRANT EXECUTE ON FUNCTION public.user_institution_ids(UUID) TO authenticated;',
        );
    });

    it('revokes PUBLIC execute on user_issuer_institution_ids and grants authenticated', () => {
        expect(migration).toContain(
            'REVOKE ALL ON FUNCTION public.user_issuer_institution_ids(UUID) FROM PUBLIC;',
        );
        expect(migration).toContain(
            'GRANT EXECUTE ON FUNCTION public.user_issuer_institution_ids(UUID) TO authenticated;',
        );
    });

    it('does not grant execute to anon/public roles', () => {
        expect(migration).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.user_institution_ids\(UUID\) TO\s+(?!authenticated)(anon|public)/i);
        expect(migration).not.toMatch(/GRANT EXECUTE ON FUNCTION public\.user_issuer_institution_ids\(UUID\) TO\s+(?!authenticated)(anon|public)/i);
    });
});
