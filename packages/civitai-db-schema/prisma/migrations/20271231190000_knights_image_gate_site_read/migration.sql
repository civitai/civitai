-- ============================================================
-- KnightsImageGate: SELECT for the main app's read role
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database).
-- Apply only after the Moderation Lead's ruling on it, dev first, then production.
--
-- The auto-feature curation selector (`src/server/services/curation-gate.ts`) reads the view
-- through the main app's replica connection. The view's own migration revokes PUBLIC and grants
-- only the Knights role, so the read role is refused until this runs. Scope: SELECT on the view
-- only. The base tables keep their grants, and nothing else is granted.
--
-- Idempotent: GRANT twice is a no-op. Skips a role that does not exist in the target database.
--
-- READ IT BACK: has_table_privilege('civitai-app-readonly', 'public."KnightsImageGate"', 'SELECT')
-- is true.
--
-- ROLLBACK: REVOKE SELECT ON public."KnightsImageGate" FROM "civitai-app-readonly"; the selector
-- then errors and, live, skips its run.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'civitai-app-readonly') THEN
    GRANT SELECT ON public."KnightsImageGate" TO "civitai-app-readonly";
  END IF;
END
$$;
