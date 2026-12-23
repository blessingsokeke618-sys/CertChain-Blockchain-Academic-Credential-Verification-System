-- Query-plan / correctness coverage for idx_credentials_fts (Issue #271).
-- Run against a database after applying migrations. Rolled back so it leaves
-- no rows behind.
--
-- This verifies the indexed expression matches BOTH:
--   - current records: metadata.credentialData.*
--   - legacy records:  top-level metadata.*

BEGIN;

-- Minimal fixture rows (only columns needed for the expression index).
-- Uses direct INSERT into credentials; in a real DB the FK columns must exist.
-- When run in isolation against a prepared test DB, ensure referenced rows exist
-- or run as part of the migration test harness that provides fixtures.

-- Expression correctness (the same expression the index uses).
SELECT
    to_tsvector('english',
      COALESCE((metadata->'credentialData'->>'studentName')::text,    (metadata->>'studentName')::text,    '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'credentialType')::text, (metadata->>'credentialType')::text, '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'degree')::text,         (metadata->>'degree')::text,         '') || ' ' ||
      COALESCE(token_id::text, '')
    ) @@ plainto_tsquery('english', 'Alice')
AS matches_current_shape
FROM (
    SELECT
        '{"credentialData":{"studentName":"Alice Example","credentialType":"degree","degree":"BSc Computer Science"}}'::jsonb AS metadata,
        'tok-current-1'::text AS token_id
) current_shape;

SELECT
    to_tsvector('english',
      COALESCE((metadata->'credentialData'->>'studentName')::text,    (metadata->>'studentName')::text,    '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'credentialType')::text, (metadata->>'credentialType')::text, '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'degree')::text,         (metadata->>'degree')::text,         '') || ' ' ||
      COALESCE(token_id::text, '')
    ) @@ plainto_tsquery('english', 'Bob')
AS matches_legacy_shape
FROM (
    SELECT
        '{"studentName":"Bob Legacy","credentialType":"diploma","degree":"BA History"}'::jsonb AS metadata,
        'tok-legacy-1'::text AS token_id
) legacy_shape;

-- Query-plan coverage: the query uses the same expression as idx_credentials_fts.
-- On a populated table with the index present the planner can choose a bitmap
-- index scan over idx_credentials_fts.
EXPLAIN (COSTS OFF)
SELECT id
FROM public.credentials
WHERE to_tsvector('english',
      COALESCE((metadata->'credentialData'->>'studentName')::text,    (metadata->>'studentName')::text,    '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'credentialType')::text, (metadata->>'credentialType')::text, '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'degree')::text,         (metadata->>'degree')::text,         '') || ' ' ||
      COALESCE(token_id::text, '')
    ) @@ plainto_tsquery('english', 'Alice');

ROLLBACK;
