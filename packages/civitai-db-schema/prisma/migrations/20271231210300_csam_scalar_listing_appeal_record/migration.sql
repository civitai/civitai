-- A CsamReport may list an image as {"id": n} or as a bare n or "n". The appeal decision record's exclusion also reads
-- the bare form, through the SQL of `CSAM_REPORT_LISTED_IMAGE_IDS_SQL` (packages/civitai-shared/src/held-media.ts),
-- which `appeal-decision-records.behavior.test.ts` pins this copy to. Its TypeScript twin is `excludedRecord` in
-- src/server/jobs/appeal-decision-records.ts; edit both together.
--
-- Apply MANUALLY, per environment, after 20271210120000_csam_comma_list_appeal_record. Re-runnable. CREATE OR REPLACE
-- keeps the function's owner and grants and leaves the trigger as it is.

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
SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL
      )
    ON CONFLICT ("appealId") DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'appeal_decision_record: appeal % not recorded: %', NEW.id, SQLERRM;
  END;
  RETURN NULL;
END;
$$;
