-- Regression coverage for Issue #272.
-- Run against a database after applying migrations.
--
-- Verifies that SECURITY DEFINER membership helpers are not executable by
-- PUBLIC/anon (which would allow probing arbitrary users' memberships).

BEGIN;

-- As an anonymous role, executing the helpers must fail.
DO $$
BEGIN
    BEGIN
        SET LOCAL ROLE anon;
        PERFORM public.user_institution_ids('00000000-0000-0000-0000-000000000000'::uuid);
        RAISE EXCEPTION 'anon should not be able to execute user_institution_ids';
    EXCEPTION
        WHEN insufficient_privilege THEN
            -- expected
            NULL;
    END;

    RESET ROLE;

    BEGIN
        SET LOCAL ROLE anon;
        PERFORM public.user_issuer_institution_ids('00000000-0000-0000-0000-000000000000'::uuid);
        RAISE EXCEPTION 'anon should not be able to execute user_issuer_institution_ids';
    EXCEPTION
        WHEN insufficient_privilege THEN
            -- expected
            NULL;
    END;

    RESET ROLE;
END;
$$;

-- As authenticated role, execution is allowed (RLS policies depend on it).
-- The call returns rows (possibly none) and must not raise privilege errors.
SET LOCAL ROLE authenticated;
SELECT COUNT(*) >= 0 AS user_institution_ids_executable FROM public.user_institution_ids('00000000-0000-0000-0000-000000000000'::uuid);
SELECT COUNT(*) >= 0 AS user_issuer_institution_ids_executable FROM public.user_issuer_institution_ids('00000000-0000-0000-0000-000000000000'::uuid);
RESET ROLE;

ROLLBACK;
