-- Read-only count for the cleanup in migration.sql. Run it before and after the apply.
-- `stale` is what migration.sql deletes; `stale_nonzero` are the ones that still list a model under
-- a base it no longer has. After the apply both read 0.

SELECT
  count(*) AS stale,
  count(*) FILTER (
    WHERE mbm."downloadCount" > 0 OR mbm."thumbsUpCount" > 0
      OR mbm."imageCount" > 0 OR mbm."generationCount" > 0
  ) AS stale_nonzero
FROM "ModelBaseModelMetric" mbm
WHERE NOT EXISTS (
  SELECT 1 FROM "ModelVersion" mv
  WHERE mv."modelId" = mbm."modelId"
    AND mv."baseModel" = mbm."baseModel"
    AND mv."status" = 'Published'
);
