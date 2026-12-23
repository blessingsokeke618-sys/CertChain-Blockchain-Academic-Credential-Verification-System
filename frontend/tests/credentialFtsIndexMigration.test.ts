import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function readSql(...segments: string[]) {
    return readFileSync(join(process.cwd(), ...segments), 'utf8');
}

describe('credential FTS index migration (issue #271)', () => {
    const migration = readSql(
        'supabase',
        'migrations',
        '20261220000000_fix_credential_fts_metadata_paths.sql',
    );

    it('rebuilds idx_credentials_fts over credentialData metadata paths', () => {
        expect(migration).toContain('DROP INDEX IF EXISTS public.idx_credentials_fts');
        expect(migration).toContain('CREATE INDEX IF NOT EXISTS idx_credentials_fts');

        // Current schema paths.
        expect(migration).toContain("metadata->'credentialData'->>'studentName'");
        expect(migration).toContain("metadata->'credentialData'->>'credentialType'");
        expect(migration).toContain("metadata->'credentialData'->>'degree'");
    });

    it('keeps legacy top-level metadata fallbacks so old records remain searchable', () => {
        expect(migration).toContain("(metadata->>'studentName')::text");
        expect(migration).toContain("(metadata->>'credentialType')::text");
        expect(migration).toContain("(metadata->>'degree')::text");

        // Fallbacks must be coalesced (credentialData first, legacy second).
        expect(migration).toContain(
            "COALESCE((metadata->'credentialData'->>'studentName')::text,    (metadata->>'studentName')::text,    '')",
        );
    });

    it('still indexes token_id for identifier lookups', () => {
        expect(migration).toContain("COALESCE(token_id::text, '')");
        expect(migration).toContain("to_tsvector('english',");
    });
});
