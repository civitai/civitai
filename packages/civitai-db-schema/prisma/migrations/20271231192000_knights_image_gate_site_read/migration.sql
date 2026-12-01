-- ============================================================
-- KnightsImageGate: SELECT for the main app's read role
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database).
-- Ruled by the Moderation Lead. Applied through the Release Captain's gate package, dev first, then
-- production, and only once the premise readback below passes.
--
-- The auto-feature curation selector (`src/server/services/curation-gate.ts`) reads the view
-- through the main app's replica connection. The view's own migration revokes PUBLIC and grants
-- only the Knights role, so the read role is refused until this runs. Scope: SELECT on the view
-- only. The base tables keep their grants, and nothing else is granted. The view reads with its
-- owner's rights, so this is safe only while the read role can already SELECT every base relation
-- behind the view: the readback checks that first, and any false stops the apply.
--
-- Idempotent: GRANT twice is a no-op. Skips a role that does not exist in the target database.
--
-- BEFORE: for every relation the live view depends on (pg_depend -> pg_rewrite), has_table_privilege
-- ('civitai-app-readonly', <rel>, 'SELECT') is true; on the view itself it is false.
-- AFTER: true on the view; knights_app's privileges unchanged.
--
-- ROLLBACK: REVOKE SELECT ON public."KnightsImageGate" FROM "civitai-app-readonly"; the selector
-- then errors, and a live run picks nothing.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'civitai-app-readonly') THEN
    GRANT SELECT ON public."KnightsImageGate" TO "civitai-app-readonly";
  END IF;
END
$$;
