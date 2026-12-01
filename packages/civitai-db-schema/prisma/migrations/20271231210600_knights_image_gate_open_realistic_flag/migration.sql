-- "KnightsImageGate", regenerated so `servable`, `skillCheckEligible` and `skillCheckLasting` also leave out an image
-- while it has an open item in the scan label flagged lane whose scan flag reads it as photographic
-- (`OPEN_REALISTIC_FLAG_SQL`, apps/knights/src/lib/server/image-gate.ts). `sweepServable` and `modReviewContent` are
-- unchanged. Only ANDed in: no column admits an image it did not admit before. Same columns in the same order, so
-- CREATE OR REPLACE keeps the grants on the view, including the main app's read role
-- (20271231192000_knights_image_gate_site_read).
--
-- Apply MANUALLY, per environment, as the owner of "Image" (SET ROLE <owner>), never as a superuser, after
-- 20271231210500_knights_image_gate_post_owner_holds and before deploying the Knights release built on it. The owner
-- reads "ScanLabelItem" and "ScanLabelFlag" (it already did).
-- Re-runnable. The SQL between the generated markers is `imageGateViewSql`'s output; `image-gate.pglite.test.ts` fails
-- if this copy differs: regenerate it rather than editing it here.

BEGIN;

DO $$
BEGIN
  IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'apply as the owner of "Image" (SET ROLE <owner>), not a superuser';
  END IF;
END
$$;

SET LOCAL search_path = pg_catalog, public;

CREATE OR REPLACE VIEW public."KnightsImageGate" AS
-- generated: imageGateViewSql
select "img"."id" as "imageId", COALESCE(((((("img"."type" = 'image' and "img"."nsfwLevel" not in (0, 32) and "img"."ingestion" != 'Blocked' and "img"."blockedFor" is null and "img"."needsReview" is null and "img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and "img"."tosViolation" = false and /* servable-image-content */ true and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and (img.id)::text NOT IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR (sf_i.id)::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR (sf_d."imageId")::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
  ) and not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and "owner"."deletedAt" is not null) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" in ('Deleted', 'UnpublishedViolation') or "m"."status" in ('Deleted', 'UnpublishedViolation') or "m"."deletedAt" is not null))) and "p"."publishedAt" is not null and "p"."publishedAt" < (now() AT TIME ZONE 'utc')) and "p"."availability" in ('Public', 'Unsearchable', 'EarlyAccess') and (not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and ("owner"."bannedAt" is not null or "owner"."muted" = true)) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" != 'Published' or "mv"."availability" = 'Private' or "m"."status" != 'Published' or "m"."availability" = 'Private')))) and NOT EXISTS (
    SELECT 1 FROM "ScanLabelItem" rf_si
    WHERE rf_si."imageId" = img.id AND rf_si.status = 'open' AND rf_si.lane = 'flagged'
      AND EXISTS (
        SELECT 1 FROM "ScanLabelFlag" rf_sf
        WHERE rf_sf."itemId" = rf_si.id AND lower(rf_sf.snapshot -> 'animeRecognition' ->> 'label') = 'real'
      ))) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
    LEFT JOIN "ModelVersion" ph_mv ON ph_mv.id = ph_p."modelVersionId"
    LEFT JOIN "Model" ph_mo ON ph_mo.id = ph_mv."modelId"
    WHERE ph_p.id = img."postId" AND (
      ph_p.metadata ->> 'unpublishedReason' = 'csam-text-hold'
      OR ph_mv.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR ph_mo.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR EXISTS (SELECT 1 FROM "PostText" ph_t
        WHERE ph_t."postId" = ph_p.id AND (ph_t."csamHeld" OR EXISTS (SELECT 1 FROM "TextScanHold" pth
    WHERE pth."entityType" = 'PostText' AND pth."entityId" = ph_t.id AND (pth.label = 'csam' AND pth.status IN ('Pending', 'Confirmed')))))
      OR EXISTS (SELECT 1 FROM "TextScanHold" ph_h
        WHERE ((ph_h."entityType" = 'Post' AND ph_h."entityId" = ph_p.id)
          OR (ph_h."entityType" = 'Model' AND ph_h."entityId" = ph_mo.id))
          AND (ph_h.label = 'csam' AND ph_h.status IN ('Pending', 'Confirmed')))
    ))
    OR EXISTS (SELECT 1 FROM "TextScanHold" h
    WHERE h."entityType" = 'TrackLyrics' AND h."entityId" = img.id AND h.label = 'csam'
      AND h.status::text IN ('Pending', 'Confirmed'))) and NOT EXISTS (SELECT 1 FROM "User" mb_u
    WHERE mb_u.id = img."userId" AND mb_u."bannedAt" IS NOT NULL
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true))), false) as "servable", COALESCE((("img"."type" = 'image' and "img"."nsfwLevel" not in (0, 32) and "img"."ingestion" != 'Blocked' and "img"."blockedFor" is null and "img"."needsReview" is null and "img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and "img"."tosViolation" = false and /* servable-image-content */ true and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and (img.id)::text NOT IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR (sf_i.id)::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR (sf_d."imageId")::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
  ) and not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and "owner"."deletedAt" is not null) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" in ('Deleted', 'UnpublishedViolation') or "m"."status" in ('Deleted', 'UnpublishedViolation') or "m"."deletedAt" is not null))) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
    LEFT JOIN "ModelVersion" ph_mv ON ph_mv.id = ph_p."modelVersionId"
    LEFT JOIN "Model" ph_mo ON ph_mo.id = ph_mv."modelId"
    WHERE ph_p.id = img."postId" AND (
      ph_p.metadata ->> 'unpublishedReason' = 'csam-text-hold'
      OR ph_mv.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR ph_mo.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR EXISTS (SELECT 1 FROM "PostText" ph_t
        WHERE ph_t."postId" = ph_p.id AND (ph_t."csamHeld" OR EXISTS (SELECT 1 FROM "TextScanHold" pth
    WHERE pth."entityType" = 'PostText' AND pth."entityId" = ph_t.id AND (pth.label = 'csam' AND pth.status IN ('Pending', 'Confirmed')))))
      OR EXISTS (SELECT 1 FROM "TextScanHold" ph_h
        WHERE ((ph_h."entityType" = 'Post' AND ph_h."entityId" = ph_p.id)
          OR (ph_h."entityType" = 'Model' AND ph_h."entityId" = ph_mo.id))
          AND (ph_h.label = 'csam' AND ph_h.status IN ('Pending', 'Confirmed')))
    ))
    OR EXISTS (SELECT 1 FROM "TextScanHold" h
    WHERE h."entityType" = 'TrackLyrics' AND h."entityId" = img.id AND h.label = 'csam'
      AND h.status::text IN ('Pending', 'Confirmed'))) and NOT EXISTS (SELECT 1 FROM "User" mb_u
    WHERE mb_u.id = img."userId" AND mb_u."bannedAt" IS NOT NULL
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true))), false) as "sweepServable", COALESCE((((((("img"."type" = 'image' and "img"."nsfwLevel" not in (0, 32) and "img"."ingestion" != 'Blocked' and "img"."blockedFor" is null and "img"."needsReview" is null and "img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and "img"."tosViolation" = false and /* servable-image-content */ true and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and (img.id)::text NOT IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR (sf_i.id)::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR (sf_d."imageId")::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
  ) and not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and "owner"."deletedAt" is not null) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" in ('Deleted', 'UnpublishedViolation') or "m"."status" in ('Deleted', 'UnpublishedViolation') or "m"."deletedAt" is not null))) and "p"."publishedAt" is not null and "p"."publishedAt" < (now() AT TIME ZONE 'utc')) and "p"."availability" in ('Public', 'Unsearchable', 'EarlyAccess') and (not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and ("owner"."bannedAt" is not null or "owner"."muted" = true)) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" != 'Published' or "mv"."availability" = 'Private' or "m"."status" != 'Published' or "m"."availability" = 'Private')))) and "img"."tosViolation" = false and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and NOT COALESCE((
    EXISTS (
      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = img."pHash" AND sb.reason = 'CSAM'
    )
    OR EXISTS (
      SELECT 1 FROM "ScanLabelItem" si
      WHERE si."imageId" = img.id AND (
        si."voidReason" = 'csam-hold'
        OR EXISTS (
          SELECT 1 FROM "ScanLabelFlag" sf WHERE sf."itemId" = si.id AND sf.snapshot ->> 'csam' = 'true'
        )
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = 'csam-realistic'
        )
      )
    )
  ), false) and not exists (select 1 as "one" from "ScanLabelItem" as "si" where "si"."imageId" = "img"."id" and (exists (select 1 as "one" from "ScanLabelFlag" as "sf" where "sf"."itemId" = "si"."id" and sf.snapshot ->> 'minorDetected' = 'true') or exists (select 1 as "one" from "ScanLabelVote" as "sv" where "sv"."itemId" = "si"."id" and ("sv"."reason" = 'school-nsfw' or "sv"."reason" like 'minor-%')))) and NOT COALESCE((img."ingestion"::text NOT IN ('Scanned', 'Blocked')), false) and NOT (
    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = img."url" AND rl_i.id = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids)))
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d
      WHERE rl_d.url = img."url" AND rl_d."imageId" = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids))
    )
    OR EXISTS (
      SELECT 1 FROM "Image" rl_p
      -- ARRAY(...) is uncorrelated, so it is computed once per statement, not per outer row.
      WHERE rl_p.url = img."url" AND rl_p."pHash" = ANY(ARRAY(
        SELECT rl_x."pHash" FROM "Image" rl_x
        WHERE rl_x.id IN (SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids) AND rl_x."pHash" IS NOT NULL
      ))
    )
  ) and not exists (select 1 as "one" from "ImageReport" as "ir" inner join "Report" as "rep" on "rep"."id" = "ir"."reportId" where "ir"."imageId" = "img"."id" and "rep"."status" in ('Pending', 'Processing')) and not exists (select 1 as "one" from "PostReport" as "pr" inner join "Report" as "rep" on "rep"."id" = "pr"."reportId" where "pr"."postId" = "img"."postId" and "rep"."status" in ('Pending', 'Processing')) and not exists (select 1 as "one" from "ImageResourceNew" as "irn" inner join "ModelVersion" as "mv" on "mv"."id" = "irn"."modelVersionId" inner join "ModelReport" as "mr" on "mr"."modelId" = "mv"."modelId" inner join "Report" as "rep" on "rep"."id" = "mr"."reportId" where "irn"."imageId" = "img"."id" and "rep"."status" in ('Pending', 'Processing')) and not exists (select 1 as "one" from "UserReport" as "ur" inner join "Report" as "rep" on "rep"."id" = "ur"."reportId" where "ur"."userId" = "img"."userId" and "rep"."status" in ('Pending', 'Processing')) and not exists (select 1 as "one" from "ImageFlag" as "f" where "f"."imageId" = "img"."id" and ("f"."promptNsfw" = true or "f"."resourcesNsfw" = true)) and not exists (select 1 as "one" from "Appeal" as "a" where "a"."entityType" = 'Image' and "a"."entityId" = "img"."id" and "a"."status" = 'Pending') and not exists (select 1 as "one" from "TextScanHold" as "t" where "t"."status" = 'Pending' and (("t"."entityType" = 'Image' and "t"."entityId" = "img"."id") or ("t"."entityType" = 'Post' and "t"."entityId" = "img"."postId"))) and not exists (select 1 as "one" from "User" as "u" where "u"."id" = "img"."userId" and ("u"."bannedAt" is not null or "u"."deletedAt" is not null or "u"."muted" = true)) and not exists (select 1 as "one" from "ImageResourceNew" as "irn" inner join "ModelVersion" as "mv" on "mv"."id" = "irn"."modelVersionId" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "irn"."imageId" = "img"."id" and ("m"."minor" = true or "m"."poi" = true)) and not exists (select 1 as "one" from "KnightsQueueItem" as "qi" where "qi"."imageId" = "img"."id" and "qi"."status" in ('Inquisitor', 'Ruling'))) and NOT EXISTS (
    SELECT 1 FROM "ScanLabelItem" rf_si
    WHERE rf_si."imageId" = img.id AND rf_si.status = 'open' AND rf_si.lane = 'flagged'
      AND EXISTS (
        SELECT 1 FROM "ScanLabelFlag" rf_sf
        WHERE rf_sf."itemId" = rf_si.id AND lower(rf_sf.snapshot -> 'animeRecognition' ->> 'label') = 'real'
      ))) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
    LEFT JOIN "ModelVersion" ph_mv ON ph_mv.id = ph_p."modelVersionId"
    LEFT JOIN "Model" ph_mo ON ph_mo.id = ph_mv."modelId"
    WHERE ph_p.id = img."postId" AND (
      ph_p.metadata ->> 'unpublishedReason' = 'csam-text-hold'
      OR ph_mv.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR ph_mo.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR EXISTS (SELECT 1 FROM "PostText" ph_t
        WHERE ph_t."postId" = ph_p.id AND (ph_t."csamHeld" OR EXISTS (SELECT 1 FROM "TextScanHold" pth
    WHERE pth."entityType" = 'PostText' AND pth."entityId" = ph_t.id AND (pth.label = 'csam' AND pth.status IN ('Pending', 'Confirmed')))))
      OR EXISTS (SELECT 1 FROM "TextScanHold" ph_h
        WHERE ((ph_h."entityType" = 'Post' AND ph_h."entityId" = ph_p.id)
          OR (ph_h."entityType" = 'Model' AND ph_h."entityId" = ph_mo.id))
          AND (ph_h.label = 'csam' AND ph_h.status IN ('Pending', 'Confirmed')))
    ))
    OR EXISTS (SELECT 1 FROM "TextScanHold" h
    WHERE h."entityType" = 'TrackLyrics' AND h."entityId" = img.id AND h.label = 'csam'
      AND h.status::text IN ('Pending', 'Confirmed'))) and NOT EXISTS (SELECT 1 FROM "User" mb_u
    WHERE mb_u.id = img."userId" AND mb_u."bannedAt" IS NOT NULL
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true))), false) as "skillCheckEligible", COALESCE((((((("img"."type" = 'image' and "img"."nsfwLevel" not in (0, 32) and "img"."ingestion" != 'Blocked' and "img"."blockedFor" is null and "img"."needsReview" is null and "img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and "img"."tosViolation" = false and /* servable-image-content */ true and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and (img.id)::text NOT IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR (sf_i.id)::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR (sf_d."imageId")::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
  ) and not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and "owner"."deletedAt" is not null) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" in ('Deleted', 'UnpublishedViolation') or "m"."status" in ('Deleted', 'UnpublishedViolation') or "m"."deletedAt" is not null))) and "p"."publishedAt" is not null and "p"."publishedAt" < (now() AT TIME ZONE 'utc')) and "p"."availability" in ('Public', 'Unsearchable', 'EarlyAccess') and (not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and ("owner"."bannedAt" is not null or "owner"."muted" = true)) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" != 'Published' or "mv"."availability" = 'Private' or "m"."status" != 'Published' or "m"."availability" = 'Private')))) and "img"."tosViolation" = false and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and NOT COALESCE((
    EXISTS (
      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = img."pHash" AND sb.reason = 'CSAM'
    )
    OR EXISTS (
      SELECT 1 FROM "ScanLabelItem" si
      WHERE si."imageId" = img.id AND (
        si."voidReason" = 'csam-hold'
        OR EXISTS (
          SELECT 1 FROM "ScanLabelFlag" sf WHERE sf."itemId" = si.id AND sf.snapshot ->> 'csam' = 'true'
        )
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = 'csam-realistic'
        )
      )
    )
  ), false) and not exists (select 1 as "one" from "ScanLabelItem" as "si" where "si"."imageId" = "img"."id" and (exists (select 1 as "one" from "ScanLabelFlag" as "sf" where "sf"."itemId" = "si"."id" and sf.snapshot ->> 'minorDetected' = 'true') or exists (select 1 as "one" from "ScanLabelVote" as "sv" where "sv"."itemId" = "si"."id" and ("sv"."reason" = 'school-nsfw' or "sv"."reason" like 'minor-%')))) and NOT (
    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = img."url" AND rl_i.id = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids)))
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d
      WHERE rl_d.url = img."url" AND rl_d."imageId" = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids))
    )
    OR EXISTS (
      SELECT 1 FROM "Image" rl_p
      -- ARRAY(...) is uncorrelated, so it is computed once per statement, not per outer row.
      WHERE rl_p.url = img."url" AND rl_p."pHash" = ANY(ARRAY(
        SELECT rl_x."pHash" FROM "Image" rl_x
        WHERE rl_x.id IN (SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids) AND rl_x."pHash" IS NOT NULL
      ))
    )
  ) and not exists (select 1 as "one" from "ImageFlag" as "f" where "f"."imageId" = "img"."id" and ("f"."promptNsfw" = true or "f"."resourcesNsfw" = true)) and not exists (select 1 as "one" from "User" as "u" where "u"."id" = "img"."userId" and ("u"."bannedAt" is not null or "u"."deletedAt" is not null or "u"."muted" = true)) and not exists (select 1 as "one" from "ImageResourceNew" as "irn" inner join "ModelVersion" as "mv" on "mv"."id" = "irn"."modelVersionId" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "irn"."imageId" = "img"."id" and ("m"."minor" = true or "m"."poi" = true))) and NOT EXISTS (
    SELECT 1 FROM "ScanLabelItem" rf_si
    WHERE rf_si."imageId" = img.id AND rf_si.status = 'open' AND rf_si.lane = 'flagged'
      AND EXISTS (
        SELECT 1 FROM "ScanLabelFlag" rf_sf
        WHERE rf_sf."itemId" = rf_si.id AND lower(rf_sf.snapshot -> 'animeRecognition' ->> 'label') = 'real'
      ))) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
    LEFT JOIN "ModelVersion" ph_mv ON ph_mv.id = ph_p."modelVersionId"
    LEFT JOIN "Model" ph_mo ON ph_mo.id = ph_mv."modelId"
    WHERE ph_p.id = img."postId" AND (
      ph_p.metadata ->> 'unpublishedReason' = 'csam-text-hold'
      OR ph_mv.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR ph_mo.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR EXISTS (SELECT 1 FROM "PostText" ph_t
        WHERE ph_t."postId" = ph_p.id AND (ph_t."csamHeld" OR EXISTS (SELECT 1 FROM "TextScanHold" pth
    WHERE pth."entityType" = 'PostText' AND pth."entityId" = ph_t.id AND (pth.label = 'csam' AND pth.status IN ('Pending', 'Confirmed')))))
      OR EXISTS (SELECT 1 FROM "TextScanHold" ph_h
        WHERE ((ph_h."entityType" = 'Post' AND ph_h."entityId" = ph_p.id)
          OR (ph_h."entityType" = 'Model' AND ph_h."entityId" = ph_mo.id))
          AND (ph_h.label = 'csam' AND ph_h.status IN ('Pending', 'Confirmed')))
    ))
    OR EXISTS (SELECT 1 FROM "TextScanHold" h
    WHERE h."entityType" = 'TrackLyrics' AND h."entityId" = img.id AND h.label = 'csam'
      AND h.status::text IN ('Pending', 'Confirmed'))) and NOT EXISTS (SELECT 1 FROM "User" mb_u
    WHERE mb_u.id = img."userId" AND mb_u."bannedAt" IS NOT NULL
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true))), false) as "skillCheckLasting", COALESCE(((("img"."type" = 'image' and "img"."nsfwLevel" not in (0, 32) and "img"."ingestion" != 'Blocked' and "img"."blockedFor" is null and "img"."needsReview" is null and "img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and "img"."tosViolation" = false and /* servable-image-content */ true and NOT COALESCE((
    img."needsReview" = 'csam'
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (img."userId" <> -1
      AND img."blockedFor" IS DISTINCT FROM 'AiNotVerified' AND (
      EXISTS (SELECT 1 FROM "CsamReport" hr WHERE hr."userId" = img."userId")
      -- Compared as text, the form "CsamReport_secondaryUserId_idx" indexes, so Postgres picks an
      -- index probe per row for a few rows or one hashed read per statement for many.
      -- secondaryUserId is stored as a JSON number; a writer that stores text must normalize it.
      -- A hand-written "007" matches no one; the pattern keeps a negative id matching no one.
      OR EXISTS (
        SELECT 1 FROM "CsamReport" hs
        WHERE hs.details ->> 'secondaryUserId' = (img."userId")::text
          AND hs.details ->> 'secondaryUserId' ~ '^[0-9]{1,18}$'
      )
    ))
  ), false) and (img.id)::text NOT IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR (sf_i.id)::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR (sf_d."imageId")::text IN (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL))
    )
  ) and not exists (select 1 as "one" from "User" as "owner" where "owner"."id" = "img"."userId" and "owner"."deletedAt" is not null) and not exists (select 1 as "one" from "ModelVersion" as "mv" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "mv"."id" = "p"."modelVersionId" and ("mv"."status" in ('Deleted', 'UnpublishedViolation') or "m"."status" in ('Deleted', 'UnpublishedViolation') or "m"."deletedAt" is not null))) and NOT COALESCE((
    (
    COALESCE((img."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )), false)
    OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(img."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    OR (
    EXISTS (
      SELECT 1 FROM "BlockedImage" sb WHERE sb.hash = img."pHash" AND sb.reason = 'CSAM'
    )
    OR EXISTS (
      SELECT 1 FROM "ScanLabelItem" si
      WHERE si."imageId" = img.id AND (
        false
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = si.id AND sv.reason = 'csam-realistic'
        )
      )
    )
  )
  )
    OR EXISTS (
      SELECT 1 FROM "Image" mw WHERE mw.url = img."url" AND mw.id <> img.id AND (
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
    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = img."url" AND rl_i.id = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids)))
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d
      WHERE rl_d.url = img."url" AND rl_d."imageId" = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids))
    )
    OR EXISTS (
      SELECT 1 FROM "Image" rl_p
      -- ARRAY(...) is uncorrelated, so it is computed once per statement, not per outer row.
      WHERE rl_p.url = img."url" AND rl_p."pHash" = ANY(ARRAY(
        SELECT rl_x."pHash" FROM "Image" rl_x
        WHERE rl_x.id IN (SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids) AND rl_x."pHash" IS NOT NULL
      ))
    )
  )
    OR EXISTS (
    SELECT 1 FROM "ImageCdnModeratorDelete" hd
    WHERE hd.url = img."url" AND hd."csamReview"
      AND NOT EXISTS (
    SELECT 1 FROM "CsamReport" cc
    WHERE (cc."userId" = hd."userId" OR cc.details ->> 'secondaryUserId' = (hd."userId")::text)
      AND cc."reportSentAt" IS NOT NULL AND COALESCE((cc.details ->> 'evidenceVerifiedAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T', false)
      AND cc.images @> jsonb_build_array(jsonb_build_object('id', hd."imageId"))
  )
  )
  ), true)) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
    LEFT JOIN "ModelVersion" ph_mv ON ph_mv.id = ph_p."modelVersionId"
    LEFT JOIN "Model" ph_mo ON ph_mo.id = ph_mv."modelId"
    WHERE ph_p.id = img."postId" AND (
      ph_p.metadata ->> 'unpublishedReason' = 'csam-text-hold'
      OR ph_mv.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR ph_mo.meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR EXISTS (SELECT 1 FROM "PostText" ph_t
        WHERE ph_t."postId" = ph_p.id AND (ph_t."csamHeld" OR EXISTS (SELECT 1 FROM "TextScanHold" pth
    WHERE pth."entityType" = 'PostText' AND pth."entityId" = ph_t.id AND (pth.label = 'csam' AND pth.status IN ('Pending', 'Confirmed')))))
      OR EXISTS (SELECT 1 FROM "TextScanHold" ph_h
        WHERE ((ph_h."entityType" = 'Post' AND ph_h."entityId" = ph_p.id)
          OR (ph_h."entityType" = 'Model' AND ph_h."entityId" = ph_mo.id))
          AND (ph_h.label = 'csam' AND ph_h.status IN ('Pending', 'Confirmed')))
    ))
    OR EXISTS (SELECT 1 FROM "TextScanHold" h
    WHERE h."entityType" = 'TrackLyrics' AND h."entityId" = img.id AND h.label = 'csam'
      AND h.status::text IN ('Pending', 'Confirmed'))) and NOT EXISTS (SELECT 1 FROM "User" mb_u
    WHERE mb_u.id = img."userId" AND mb_u."bannedAt" IS NOT NULL
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true))), false) as "modReviewContent" from "Image" as "img" inner join "Post" as "p" on "p"."id" = "img"."postId"
-- end generated
;

REVOKE ALL ON public."KnightsImageGate" FROM PUBLIC;

COMMIT;
