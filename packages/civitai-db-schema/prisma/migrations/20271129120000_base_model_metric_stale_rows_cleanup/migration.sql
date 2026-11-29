-- One-off data cleanup, applied by hand. Safe to re-run: it only deletes rows that are stale when it runs.
--
-- ModelBaseModelMetric kept a row for every base model a model ever had a Published version of, so a
-- relabel or unpublish left the model listed, and ranked, under a base it no longer has. The metrics
-- job now drops these as it processes each model; this removes the ones already there. Same rule as
-- `deleteStaleBaseModelRows` (src/server/metrics/basemodel.metrics.ts).
--
-- Count first with dry-run.sql. Dry run: this file inside BEGIN; ... ROLLBACK;. It deletes 5,000 rows
-- per statement, all in the one transaction the DO block runs in; the table has no DELETE trigger.

DO $$
DECLARE
  deleted int;
BEGIN
  LOOP
    DELETE FROM "ModelBaseModelMetric" mbm
    WHERE ("modelId", "baseModel") IN (
      SELECT s."modelId", s."baseModel"
      FROM "ModelBaseModelMetric" s
      WHERE NOT EXISTS (
        SELECT 1 FROM "ModelVersion" mv
        WHERE mv."modelId" = s."modelId"
          AND mv."baseModel" = s."baseModel"
          AND mv."status" = 'Published'
      )
      LIMIT 5000
    );
    GET DIAGNOSTICS deleted = ROW_COUNT;
    RAISE NOTICE 'deleted % stale ModelBaseModelMetric rows', deleted;
    EXIT WHEN deleted = 0;
  END LOOP;
END $$;
