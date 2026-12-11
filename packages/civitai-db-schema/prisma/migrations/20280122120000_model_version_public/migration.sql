-- model_version_public: the model versions civitai.com lists to a signed-out viewer, as a view a
-- read-only consumer (e.g. the models registry origin) can read with SELECT on the view alone.
-- The statement below is copied from programmability/model_version_public.sql, whose header
-- lists each gate and where the site applies it; model-version-public.pglite.test.ts fails if the
-- two differ.
--
-- NOT AUTO-APPLIED: a human runs this file by hand (see CLAUDE.md -> Database), dev first, then
-- production. Nothing in this repo reads the view yet, so it can be applied at any time.
--
-- Apply it as the owner of the site tables (the role that owns "ModelVersion"). The view runs with
-- its owner's rights, so a consumer's access must not hang on a personal role's grants; and only
-- its owner can CREATE OR REPLACE it later.
--
-- Alters no table: it creates one view and adds no column, so no publication's table or column
-- list changes (pg_publication_tables is unaffected) and no subscriber needs anything first. No
-- table is rewritten or locked exclusively.
--
-- Idempotent: CREATE OR REPLACE VIEW, so re-running it (as its owner) is harmless. A later change
-- to the body may add columns only at the end; renaming or retyping "id" / "modelId" needs a DROP
-- VIEW first. It depends on every column it names: a later migration that drops or retypes one of
-- them must drop or replace this view first.
--
-- Locks: AccessShare on "ModelVersion", "Model" and "User" while it is created; it waits only
-- behind an exclusive lock already queued on one of them, which the lock_timeout caps.
--
-- No grants here: the consumer's role is granted SELECT on the view outside this repo.

BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE OR REPLACE VIEW public.model_version_public AS
SELECT mv.id, mv."modelId"
FROM "ModelVersion" mv
JOIN "Model" m ON m.id = mv."modelId"
JOIN "User" u ON u.id = m."userId"
WHERE m.status = 'Published'
  AND m."deletedAt" IS NULL
  AND m.availability <> 'Private'
  AND m.mode IS DISTINCT FROM 'TakenDown'
  AND NOT m.poi
  AND NOT m.unlisted
  AND NOT m."tosViolation"
  AND NOT m.minor
  AND mv.status = 'Published'
  AND mv.availability <> 'Private'
  AND (mv."publishedAt" IS NULL OR mv."publishedAt" <= now())
  AND u."deletedAt" IS NULL
  AND u."bannedAt" IS NULL;
COMMIT;
