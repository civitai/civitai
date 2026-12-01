-- label_store.training_examples, regenerated from labelStoreHeldSql: it also leaves out an image while its post, model
-- or owner is held, and shows it again once that lifts.
-- The SQL between each pair of generated markers is that function's output, and `label-store-flags.test.ts` fails if
-- this copy differs: regenerate it rather than editing it here.
-- The legs run in a LATERAL subquery behind OFFSET 0, one row at a time: their report and hash sets are still read once
-- per statement, and each per-row leg stays an index probe. In the WHERE clause, the planner prices those sets per row
-- and can swap a probe for a scan of the whole of "Image".
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20271231210100_label_store_held_twin_index.
-- Re-runnable.
-- Same columns in the same order, so CREATE OR REPLACE keeps the grants on the view, and pipeline_failures, which
-- selects from it, follows.
CREATE OR REPLACE VIEW label_store.training_examples WITH (security_barrier) AS
SELECT
  s."id" AS "subjectId", s."subjectType", s."subjectId" AS "siteId", s."contentHash", s."pHash",
  CASE WHEN s."bytesExpireAt" > now() THEN s."bytesRef" END AS "bytesRef",
  CASE WHEN s."bytesExpireAt" > now() THEN s."bytesExpireAt" END AS "bytesExpireAt",
  s."snapshot", c."question", c."questionVersion", c."outcome", c."humanLabels", c."agreeing",
  c."unanimous", c."rule", c."modelValue", c."modelRef", c."modelAgrees", c."computedAt"
FROM label_store.consensus c
JOIN label_store.subject s ON s."id" = c."subjectId"
-- Nested CASE, so a subject id outside integer range is never cast.
LEFT JOIN public."Image" img ON img."id" = CASE
  WHEN s."subjectType" = 'image' AND s."subjectId" ~ '^[0-9]{1,10}$' THEN
    CASE WHEN s."subjectId"::bigint <= 2147483647 THEN s."subjectId"::integer END
END
CROSS JOIN LATERAL (
  SELECT
-- generated: labelStoreHeldSql
(NOT COALESCE((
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
  ) and NOT (img."userId" <> -1 AND (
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
    )) and NOT COALESCE((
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
  ), false) and NOT (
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
  ) and not exists (select 1 as "one" from "ImageResourceNew" as "irn" inner join "ModelVersion" as "mv" on "mv"."id" = "irn"."modelVersionId" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "irn"."imageId" = "img"."id" and ("m"."minor" = true or "m"."poi" = true)) and not exists (select 1 as "one" from "TextScanHold" as "t" where "t"."status" = 'Pending' and (("t"."entityType" = 'Image' and "t"."entityId" = "img"."id") or ("t"."entityType" = 'Post' and "t"."entityId" = "img"."postId"))) and not exists (select 1 as "one" from "ScanLabelItem" as "si" where "si"."imageId" = "img"."id" and (exists (select 1 as "one" from "ScanLabelFlag" as "sf" where "sf"."itemId" = "si"."id" and sf.snapshot ->> 'minorDetected' = 'true') or exists (select 1 as "one" from "ScanLabelVote" as "sv" where "sv"."itemId" = "si"."id" and ("sv"."reason" = 'school-nsfw' or "sv"."reason" like 'minor-%')))) and (("img"."nsfwLevel" != 0 and "img"."nsfwLevel" < 4) or not exists (select 1 as "one" from "TagsOnImageDetails" as "st" where "st"."imageId" = "img"."id" and "st"."tagId" in (5351, 306619, 154326, 161829, 163032) and "st"."disabled" = false)) and NOT COALESCE(img."pHash" IN (
    SELECT ht_q."pHash" FROM "Image" ht_q WHERE ht_q."needsReview" = 'csam' AND ht_q."pHash" IS NOT NULL
    UNION ALL
    SELECT ht_b."pHash" FROM "Image" ht_b
    WHERE ht_b."blockedFor" ILIKE '%csam%' AND ht_b."pHash" IS NOT NULL
      AND EXISTS (
      SELECT 1 FROM unnest(string_to_array(ht_b."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )
    UNION ALL
    SELECT ht_h.hash FROM "BlockedImage" ht_h WHERE ht_h.reason = 'CSAM'
    UNION ALL
    SELECT ht_o."pHash" FROM "Image" ht_o
    WHERE ht_o."userId" = ANY(ARRAY(
        SELECT CASE WHEN ht_n."userId" ~ '^[0-9]{1,18}$' THEN (ht_n."userId")::bigint END
        FROM (
  SELECT hc."userId"::text AS "userId"
  FROM "CsamReport" hc
  WHERE hc."userId" IS NOT NULL AND true
  UNION
  SELECT hs.details ->> 'secondaryUserId'
  FROM "CsamReport" hs
  WHERE hs.details ->> 'secondaryUserId' IS NOT NULL AND true
) ht_n
      ))
      AND ht_o."userId" <> -1
      AND ht_o."pHash" IS NOT NULL
    UNION ALL
    SELECT ht_s."pHash" FROM "ScanLabelItem" ht_si JOIN "Image" ht_s ON ht_s.id = ht_si."imageId"
    WHERE ht_s."pHash" IS NOT NULL AND (
        ht_si."voidReason" = 'csam-hold'
        OR EXISTS (
          SELECT 1 FROM "ScanLabelFlag" sf WHERE sf."itemId" = ht_si.id AND sf.snapshot ->> 'csam' = 'true'
        )
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = ht_si.id AND sv.reason = 'csam-realistic'
        )
      )
    UNION ALL
    SELECT ht_l."pHash" FROM "Image" ht_l
    WHERE ht_l.id = ANY(ARRAY(SELECT CASE WHEN rl_ids.id ~ '^[0-9]{1,18}$' THEN (rl_ids.id)::bigint END
  FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) rl_ids)) AND ht_l."pHash" IS NOT NULL
  ), false) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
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
      AND COALESCE(mb_u.meta -> 'banDetails' ->> 'reasonCode' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'), true)))
-- end generated
    AS "notHeld"
  OFFSET 0
) held
WHERE c."trainable" AND s."excludedAt" IS NULL
  -- An image subject with no Image row is held back, since its flags can no longer be read.
  AND COALESCE(
-- generated: labelStoreImageFlagsSql
("img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and ("img"."needsReview" is null or "img"."needsReview" not in ('minor', 'poi')) and (img.metadata ->> 'accountDeletionPriorNeedsReview' is null or img.metadata ->> 'accountDeletionPriorNeedsReview' not in ('minor', 'poi')))
-- end generated
  , s."subjectType" <> 'image')
  AND (img."id" IS NULL OR COALESCE(held."notHeld", false));
