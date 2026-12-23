-- =====================================================================
-- Fix credential FTS index to target credentialData metadata paths
-- =====================================================================
-- Issue #271
--
-- The original idx_credentials_fts GIN index built a tsvector from
-- top-level metadata keys (metadata->>'studentName', etc.). Credential
-- metadata is stored under metadata.credentialData.*, so the index did
-- not contain the real searchable values.
--
-- Rebuild the index over the nested credentialData paths, with fallbacks
-- to the legacy top-level keys so pre-migration/legacy records remain
-- searchable.
-- =====================================================================

DROP INDEX IF EXISTS public.idx_credentials_fts;

CREATE INDEX IF NOT EXISTS idx_credentials_fts
  ON public.credentials USING gin(
    to_tsvector('english',
      COALESCE((metadata->'credentialData'->>'studentName')::text,    (metadata->>'studentName')::text,    '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'credentialType')::text, (metadata->>'credentialType')::text, '') || ' ' ||
      COALESCE((metadata->'credentialData'->>'degree')::text,         (metadata->>'degree')::text,         '') || ' ' ||
      COALESCE(token_id::text, '')
    )
  );

COMMENT ON INDEX public.idx_credentials_fts IS
  'FTS index over credential metadata. Prefers metadata.credentialData.* (current schema) with legacy top-level metadata.* fallbacks; includes token_id.';
