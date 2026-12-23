-- =====================================================================
-- Restrict institution SELECT access to public-safe fields
-- =====================================================================
-- Issue #270
--
-- The "Authenticated users can read institution names" RLS policy granted
-- any authenticated user SELECT on institution rows, exposing non-public
-- columns (email, auth_user_id, internal provisioning fields, etc.).
--
-- Replace it with a narrow public registry view that exposes only the
-- fields required by the public issuer registry. Direct table SELECT for
-- arbitrary authenticated users is removed; own-data/admin policies remain.
-- =====================================================================

-- Remove the overly-permissive policy (name kept for compatibility).
DROP POLICY IF EXISTS "Authenticated users can read institution names" ON public.institutions;

-- Public-safe projection for the issuer registry / public verification UI.
-- SECURITY DEFINER view (default) so it can expose only these columns without
-- granting broad table SELECT. Do NOT add non-public columns here.
CREATE OR REPLACE VIEW public.institution_registry
WITH (security_invoker = false)
AS
SELECT
    id,
    name,
    wallet_address,
    authorization_tx_hash,
    created_at,
    status,
    verified
FROM public.institutions;

COMMENT ON VIEW public.institution_registry IS
    'Public-safe institution fields for the issuer registry. Excludes PII/internal columns (email, auth_user_id, etc.).';

-- Allow the public registry to be read by anon and authenticated clients.
REVOKE ALL ON public.institution_registry FROM PUBLIC;
GRANT SELECT ON public.institution_registry TO anon, authenticated;
