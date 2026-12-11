-- model_version_public: the model versions civitai.com lists to a signed-out viewer, as a view a
-- read-only consumer (e.g. the models registry origin) can read with SELECT on the view alone.
-- The statement below is copied from programmability/model_version_public.sql, whose header
-- lists each gate and where the site applies it; model-version-public.pglite.test.ts fails if the
-- two differ.
--
-- NOT AUTO-APPLIED: a human runs this file by hand (see CLAUDE.md -> Database), dev first, then
-- production. Nothing in this repo reads the view yet, so it can be applied at any time.
--
-- Alters no table: it creates one view and adds no column, so no publication's table or column
-- list changes (pg_publication_tables is unaffected) and no subscriber needs anything first. No
-- table is rewritten or locked exclusively.
--
-- Idempotent: CREATE OR REPLACE VIEW, so re-running it is harmless. A later change to the body may
-- add columns only at the end; renaming or retyping "id" / "modelId" needs a DROP VIEW first.
--
-- No grants here: the consumer's role is granted SELECT on the view outside this repo.

BEGIN;
CREATE OR REPLACE VIEW model_version_public AS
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
