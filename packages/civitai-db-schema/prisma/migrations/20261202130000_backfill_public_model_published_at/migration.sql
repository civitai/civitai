-- Idempotent data backfill: applied by hand, possibly more than once. No schema change.
--
-- Published, non-Private models and versions with a NULL "publishedAt". Model search's vector
-- sync requires "publishedAt", so these models are missing from the semantic index, though they
-- are public and the Meilisearch index holds them.
--
-- Private models are left alone on purpose: privateModelFromTraining leaves the model's
-- "publishedAt" NULL, and publishPrivateModel stamps it when it publishes the versions, dating
-- the model from then. Private versions are skipped for the same reason: a date written here
-- would survive their go-public.
--
-- Dates:
--   Model:        earliest Published version's "publishedAt", else earliest version "createdAt",
--                 else the model's "createdAt".
--   ModelVersion: its own "createdAt".
--
-- The guard aborts the transaction if the matched set is far larger than expected, so a wrong
-- predicate cannot rewrite the table.

BEGIN;

DO $$
DECLARE
  model_count int;
  version_count int;
BEGIN
  SELECT count(*) INTO model_count
  FROM "Model" m
  WHERE m.status = 'Published' AND m."publishedAt" IS NULL AND m."deletedAt" IS NULL
    AND m.availability <> 'Private';

  SELECT count(*) INTO version_count
  FROM "ModelVersion" mv
  JOIN "Model" m ON m.id = mv."modelId"
  WHERE mv.status = 'Published' AND mv."publishedAt" IS NULL AND m."deletedAt" IS NULL
    AND m.availability <> 'Private' AND mv.availability <> 'Private';

  RAISE NOTICE 'backfill publishedAt: % models, % versions', model_count, version_count;
  IF model_count > 400 OR version_count > 1100 THEN
    RAISE EXCEPTION 'refusing: % models / % versions is more than expected (max 400 / 1100)',
      model_count, version_count;
  END IF;
END $$;

-- Models first, so the formula reads the versions' dates as they were.
UPDATE "Model" m
SET "publishedAt" = COALESCE(
  (SELECT min(mv."publishedAt") FROM "ModelVersion" mv
    WHERE mv."modelId" = m.id AND mv.status = 'Published' AND mv."publishedAt" IS NOT NULL),
  (SELECT min(mv."createdAt") FROM "ModelVersion" mv WHERE mv."modelId" = m.id),
  m."createdAt"
)
WHERE m.status = 'Published' AND m."publishedAt" IS NULL AND m."deletedAt" IS NULL
  AND m.availability <> 'Private';

UPDATE "ModelVersion" mv
SET "publishedAt" = mv."createdAt"
FROM "Model" m
WHERE m.id = mv."modelId"
  AND mv.status = 'Published' AND mv."publishedAt" IS NULL AND m."deletedAt" IS NULL
  AND m.availability <> 'Private' AND mv.availability <> 'Private';

COMMIT;
