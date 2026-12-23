-- =====================================================================
-- ACREDIA-STELLAR — GDPR ERASURE NOT NULL EMAIL FIX (IDEMPOTENT)
-- Issue #269: Make GDPR erasure compatible with NOT NULL email constraints
-- =====================================================================
-- Run AFTER 20260801000000_gdpr_erasure.sql on any existing database.
-- Safe to re-run: CREATE OR REPLACE.
--
-- Why this exists:
--   The original process_erasure() set students.email, institutions.email,
--   and profiles.email to NULL, but the base schema declares those columns
--   NOT NULL (and UNIQUE). That caused a constraint violation and left
--   erasure requests stuck in 'processing'. We redact with deterministic
--   pseudonymous values instead so the row no longer exposes the original
--   email while remaining schema-compatible.
-- =====================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.process_erasure(p_request_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_user_id uuid;
    v_redacted_email text;
BEGIN
    -- Lock the request row and validate it.
    SELECT auth_user_id INTO v_user_id
    FROM public.erasure_requests
    WHERE id = p_request_id AND status IN ('pending', 'processing')
    FOR UPDATE SKIP LOCKED;

    IF v_user_id IS NULL THEN
        RAISE EXCEPTION 'Erasure request % not found or already processed', p_request_id;
    END IF;

    -- Deterministic pseudonym: unique per user, preserves NOT NULL/UNIQUE
    -- email constraints, and does not expose the original email.
    v_redacted_email := 'deleted+' || v_user_id::text || '@erased.certchain.invalid';

    -- Mark as processing.
    UPDATE public.erasure_requests
    SET status = 'processing'
    WHERE id = p_request_id;

    -- Redact student PII.
    UPDATE public.students
    SET
        name  = '[deleted]',
        email = v_redacted_email
    WHERE auth_user_id = v_user_id;

    -- Redact institution PII.
    UPDATE public.institutions
    SET
        name  = '[deleted]',
        email = v_redacted_email
    WHERE auth_user_id = v_user_id;

    -- Redact profile PII (email + full_name).
    UPDATE public.profiles
    SET
        email     = v_redacted_email,
        full_name = NULL
    WHERE id = v_user_id;

    -- Redact credential metadata (JSONB field may contain studentName etc.).
    -- ipfs_hash and blockchain_hash are retained as non-PII pointers.
    UPDATE public.credentials
    SET metadata = '{"redacted": true}'::jsonb
    WHERE student_id IN (
        SELECT id FROM public.students WHERE auth_user_id = v_user_id
    );

    -- Mark complete.
    UPDATE public.erasure_requests
    SET status = 'completed', completed_at = NOW()
    WHERE id = p_request_id;
END;
$$;

-- process_erasure is NOT granted to authenticated users — only callable
-- by the server-side service_role client.
REVOKE ALL ON FUNCTION public.process_erasure(uuid) FROM PUBLIC;

COMMIT;
