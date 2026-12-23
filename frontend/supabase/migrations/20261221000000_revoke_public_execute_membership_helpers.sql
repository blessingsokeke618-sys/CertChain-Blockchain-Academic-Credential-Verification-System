-- =====================================================================
-- Revoke public execute on SECURITY DEFINER membership helpers
-- =====================================================================
-- Issue #272
--
-- user_institution_ids() and user_issuer_institution_ids() are
-- SECURITY DEFINER helpers used by RLS policies. Without an explicit
-- privilege grant, PUBLIC could execute them and probe another user's
-- institution memberships by passing an arbitrary user id.
--
-- Lock them down to the authenticated role (the same pattern used by
-- public.is_admin()).
-- =====================================================================

REVOKE ALL ON FUNCTION public.user_institution_ids(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_institution_ids(UUID) TO authenticated;

REVOKE ALL ON FUNCTION public.user_issuer_institution_ids(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.user_issuer_institution_ids(UUID) TO authenticated;
