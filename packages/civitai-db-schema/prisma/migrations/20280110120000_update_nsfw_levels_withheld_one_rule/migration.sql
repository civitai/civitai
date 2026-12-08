-- update_nsfw_levels_new: the withheld guard regenerated from keepsWithheldLevelSql (its first-rating
-- form), and a minor-flagged row whose lowering it refuses goes to minor review at the level it keeps.
-- update_nsfw_levels and update_nsfw_level now run update_nsfw_levels_new, same signatures.
-- Apply after 20280108130400. Mirrors programmability/update_nsfw_level.sql.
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
CREATE OR REPLACE FUNCTION update_nsfw_levels_new(image_ids INTEGER[])
RETURNS VOID AS $$
BEGIN
  WITH image_level AS (
    SELECT
      toi."imageId",
      CASE
        WHEN bool_or(t."nsfwLevel" = 32) THEN 32
        WHEN bool_or(t."nsfwLevel" = 16) THEN 16
        WHEN bool_or(t."nsfwLevel" = 8) THEN 8
        WHEN bool_or(t."nsfwLevel" = 4) THEN 4
        WHEN bool_or(t."nsfwLevel" = 2) THEN 2
        ELSE 1
      END "nsfwLevel"
    FROM "TagsOnImageDetails" toi
    LEFT JOIN "Tag" t ON t.id = toi."tagId" AND t."nsfwLevel" > 1
    WHERE toi."imageId" = ANY(image_ids) AND NOT toi."disabled"
    GROUP BY toi."imageId"
  ), floored AS (
    SELECT
      il."imageId",
      GREATEST(
        il."nsfwLevel",
        CASE
          WHEN jsonb_typeof(i."metadata" -> 'judgeRating' -> 'nsfwLevel') = 'number'
            AND (i."metadata" -> 'judgeRating' -> 'nsfwLevel')::text IN ('1', '2', '4', '8', '16')
          THEN (i."metadata" -> 'judgeRating' -> 'nsfwLevel')::text::int
          ELSE 0
        END
      ) "nsfwLevel"
    FROM image_level il
    JOIN "Image" i ON i.id = il."imageId"
  )
  UPDATE "Image" i SET ("nsfwLevel", "needsReview") = (
    SELECT lv."nsfwLevel", CASE
      WHEN i."needsReview" IN ('csam', 'appeal') THEN i."needsReview"
      -- The tags' level, or the level a refused lowering keeps.
      WHEN (i."scanJobs"->'hasMinor')::boolean
        AND ((f."nsfwLevel" > 1 AND f."nsfwLevel" < 32) OR (lv."nsfwLevel" > 1 AND lv."nsfwLevel" < 32))
        THEN 'minor'
        ELSE i."needsReview"
      END
    -- Read on the row being written: a hold set on the row itself while this waits on it counts.
    FROM (SELECT CASE WHEN (f."nsfwLevel" <= i."nsfwLevel" AND COALESCE((
    (
    COALESCE((i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )), false)
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (
    EXISTS (
      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = i."pHash" AND sb.reason = 'CSAM'
    )
    OR EXISTS (
      SELECT 1 FROM "ScanLabelItem" si
      WHERE si."imageId" = i.id AND (
        false
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = 'csam-realistic'
        )
      )
    )
  )
  )
    OR EXISTS (
      SELECT 1 FROM "Image" mw WHERE mw.url = i."url" AND mw.id <> i.id AND (
    COALESCE((mw."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(mw."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )), false)
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(mw."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (
    EXISTS (
      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = mw."pHash" AND sb.reason = 'CSAM'
    )
    OR EXISTS (
      SELECT 1 FROM "ScanLabelItem" si
      WHERE si."imageId" = mw.id AND (
        false
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = 'csam-realistic'
        )
      )
    )
  )
  )
    )
    OR (
    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = i."url" AND rl_i.id = ANY(ARRAY(SELECT CASE WHEN rl_ids."imageId" ~ '^[0-9]{1,18}$' THEN (rl_ids."imageId")::bigint END
  FROM "CsamReportListedImage" rl_ids)))
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d
      WHERE rl_d.url = i."url" AND rl_d."imageId" = ANY(ARRAY(SELECT CASE WHEN rl_ids."imageId" ~ '^[0-9]{1,18}$' THEN (rl_ids."imageId")::bigint END
  FROM "CsamReportListedImage" rl_ids))
    )
    OR EXISTS (
      SELECT 1 FROM "Image" rl_p
      -- ARRAY(...) is uncorrelated, so it is computed once per statement, not per outer row.
      WHERE rl_p.url = i."url" AND rl_p."pHash" = ANY(ARRAY(
        SELECT rl_x."pHash" FROM "Image" rl_x
        WHERE rl_x.id IN (SELECT CASE WHEN rl_ids."imageId" ~ '^[0-9]{1,18}$' THEN (rl_ids."imageId")::bigint END
  FROM "CsamReportListedImage" rl_ids) AND rl_x."pHash" IS NOT NULL
      ))
    )
  )
    OR EXISTS (
    SELECT 1 FROM "ImageCdnModeratorDelete" hd
    WHERE hd.url = i."url" AND hd."csamReview"
      AND NOT EXISTS (
    SELECT 1 FROM "CsamReport" cc
    WHERE (cc."userId" = hd."userId" OR cc.details ->> 'secondaryUserId' = (hd."userId")::text)
      AND cc."reportSentAt" IS NOT NULL AND COALESCE((cc.details ->> 'evidenceVerifiedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T', false)
      AND cc.images @> jsonb_build_array(jsonb_build_object('id', hd."imageId"))
  )
  )
  ), true)) THEN i."nsfwLevel" ELSE f."nsfwLevel" END "nsfwLevel") lv
  )
  FROM floored f
  WHERE f."imageId" = i.id AND NOT i."nsfwLevelLocked" AND f."nsfwLevel" != i."nsfwLevel" AND i.ingestion = 'Scanned' AND "blockedFor" IS NULL;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION update_nsfw_levels(image_ids INTEGER[])
RETURNS VOID AS $$
BEGIN
  PERFORM update_nsfw_levels_new(image_ids);
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION update_nsfw_level(VARIADIC image_ids INTEGER[])
RETURNS VOID AS $$
BEGIN
	PERFORM update_nsfw_levels_new(image_ids);
END;
$$ LANGUAGE plpgsql;
COMMIT;
