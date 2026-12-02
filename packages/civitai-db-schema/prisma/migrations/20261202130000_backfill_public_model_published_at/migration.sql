-- Idempotent data backfill: applied by hand, possibly more than once. No schema change.
--
-- Published, non-Private models and versions with a NULL "publishedAt". Model search's vector
-- sync requires "publishedAt", so these models are missing from the semantic index, though they
-- are public and the Meilisearch index holds them. They come from the republish path that skipped
-- "publishedAt" before #2441 (2026-06-09) made it write-once.
--
-- Private models are left alone on purpose: privateModelFromTraining leaves Model."publishedAt"
-- NULL, and publishPrivateModel stamps it only while NULL, which is what dates a private model
-- from the day it goes public.
--
-- Dates:
--   Model:        earliest Published version's "publishedAt", else earliest version "createdAt",
--                 else the model's "createdAt".
--   ModelVersion: its own "createdAt".
--
-- The guard aborts the whole transaction if the set is much larger than sized on 2026-12-02
-- (324 models, 892 versions), so a wrong predicate cannot rewrite the table.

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
    AND m.availability <> 'Private';

  RAISE NOTICE 'backfill publishedAt: % models, % versions', model_count, version_count;
  IF model_count > 400 OR version_count > 1100 THEN
    RAISE EXCEPTION 'refusing: % models / % versions is more than sized (324 / 892)',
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
  AND m.availability <> 'Private';

COMMIT;
