-- The appeal decision record's exclusion reads CsamReport listings from "CsamReportListedImage" (kept by the triggers
-- 20280108130000_csam_report_listed_image adds) instead of expanding "CsamReport".images. Same answers: a cost change
-- only. The listing is CSAM_REPORT_LISTED_IMAGE_IDS_SQL (packages/civitai-shared/src/held-media.ts), which
-- `appeal-decision-records.behavior.test.ts` pins this copy to. Its TypeScript twin is `excludedRecord` in
-- src/server/jobs/appeal-decision-records.ts.
--
-- Apply MANUALLY, per environment, as the function's owner, after 20280108130000_csam_report_listed_image (the owner
-- needs SELECT on "CsamReportListedImage"; that migration copies it from SELECT on "CsamReport"). Re-runnable.
-- CREATE OR REPLACE keeps the function's owner and grants and leaves the trigger as it is.

-- One transaction with lock_timeout: on "canceling statement due to lock timeout" it rolls back whole; run it again.
-- It refuses, changing nothing, while a migration it needs is missing.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
BEGIN
  IF to_regclass('public."CsamReportListedImage"') IS NULL THEN
    RAISE EXCEPTION 'apply 20280108130000_csam_report_listed_image first: "CsamReportListedImage" is missing';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION appeal_decision_record()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  BEGIN
    INSERT INTO "AppealDecisionRecord" (
      "appealId", "imageId", "imageUrl", "pHash", "promptHash", "nsfwLevel",
      "nsfwLevelLocked", "nsfwLevelReason", "aiNsfwLevel", "blockedFor", "decision", "resolvedReason",
      "decidedAt"
    )
    SELECT
      NEW.id, i.id, i.url, i."pHash", md5(i.meta->>'prompt'), i."nsfwLevel",
      i."nsfwLevelLocked", i.metadata->>'nsfwLevelReason', i."aiNsfwLevel", i."blockedFor",
      -- "resolvedAt" is a zoneless timestamp holding UTC (Prisma's convention).
      NEW.status::text, NEW."resolvedReason", coalesce(NEW."resolvedAt" AT TIME ZONE 'UTC', now())
    FROM "Image" i
    WHERE i.id = NEW."entityId"
      AND i."needsReview" IS DISTINCT FROM 'csam'
      AND NOT EXISTS (
        SELECT 1 FROM unnest(string_to_array(i."blockedFor", ',')) AS mw_reason(value)
        WHERE lower(btrim(mw_reason.value)) = 'csam'
      )
      AND i."userId" NOT IN (SELECT c."userId" FROM "CsamReport" c WHERE c."userId" IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM "CsamReport" c
        WHERE c.images @> jsonb_build_array(jsonb_build_object('id', i.id))
      )
      AND (i.id)::text NOT IN (
SELECT li."imageId" AS id FROM "CsamReportListedImage" li
      )
    ON CONFLICT ("appealId") DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'appeal_decision_record: appeal % not recorded: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;
COMMIT;
