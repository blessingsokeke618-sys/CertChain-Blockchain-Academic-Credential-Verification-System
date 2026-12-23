import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function readSql(...segments: string[]) {
    return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

describe('institution public registry restriction (issue #270)', () => {
    const migration = readSql(
        'supabase',
        'migrations',
        '20261222000000_restrict_institution_public_select.sql',
    );

    it('drops the permissive authenticated SELECT policy on institutions', () => {
        expect(migration).toContain(
            'DROP POLICY IF EXISTS "Authenticated users can read institution names" ON public.institutions;',
        );
    });

    it('creates a public-safe registry view with only non-PII columns', () => {
        expect(migration).toContain('CREATE OR REPLACE VIEW public.institution_registry');
        expect(migration).toContain('id,');
        expect(migration).toContain('name,');
        expect(migration).toContain('wallet_address,');
        expect(migration).toContain('authorization_tx_hash,');
        expect(migration).toContain('created_at,');
        expect(migration).toContain('status,');
        expect(migration).toContain('verified');

        // Must not expose PII/internal columns.
        expect(migration).not.toMatch(/\bemail\b/i);
        expect(migration).not.toMatch(/\bauth_user_id\b/i);
    });

    it('grants view read access only to anon/authenticated (not PUBLIC)', () => {
        expect(migration).toContain('REVOKE ALL ON public.institution_registry FROM PUBLIC;');
        expect(migration).toContain('GRANT SELECT ON public.institution_registry TO anon, authenticated;');
    });
});
