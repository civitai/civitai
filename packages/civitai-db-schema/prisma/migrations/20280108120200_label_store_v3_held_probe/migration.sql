-- label_store.v3_image_held, probing per image: the same held-media rule, read through labelStoreV3HeldSql
-- (apps/knights/src/lib/server/image-gate.ts), whose CSAM report listing and pHash-twin legs probe
-- "CsamReport_listed_ids_idx" and "Image_pHash_idx" for the one image instead of collecting every held image per call.
-- label-store-flags.test.ts fails if this copy differs: regenerate it rather than editing it here. Same columns, so
-- CREATE OR REPLACE keeps the view's owner and grants, and v3_image_allowed, which reads it twice, follows.
-- And jit off on the V3 routines: a per-image call never repays a JIT compile.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20280103120000_label_store_v3_shadow,
-- 20280108120000_csam_report_listed_ids_idx, and 20280108120100_image_phash_idx built and valid. Re-runnable. The file
-- is one transaction: without both indexes valid, the view's probes would scan whole tables per call, so the block
-- below raises, the rest of the file fails, and COMMIT rolls back, leaving the view as it was.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public."Image_pHash_idx"') AND i.indisvalid
      AND i.indrelid = 'public."Image"'::regclass
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('public."CsamReport_listed_ids_idx"') AND i.indisvalid
      AND i.indrelid = 'public."CsamReport"'::regclass
  ) THEN
    RAISE EXCEPTION 'Image_pHash_idx or CsamReport_listed_ids_idx is missing or not valid: apply 20280108120000 and 20280108120100 first';
  END IF;
END;
$$;

SET search_path = pg_catalog, public, pg_temp;
CREATE OR REPLACE VIEW label_store.v3_image_held AS
SELECT img."id" AS "imageId",
  COALESCE(
-- generated: labelStoreV3HeldSql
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
  ), false) and NOT EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(img.id)::bigint]
  ) and NOT (
    EXISTS (
      SELECT 1 FROM "Image" sf_i
      WHERE sf_i.url = img.url AND sf_i.id <> img.id
        AND ((sf_i."needsReview" = 'csam' OR EXISTS (
      SELECT 1 FROM unnest(string_to_array(sf_i."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    )) OR EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(sf_i.id)::bigint]
  ))
    )
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" sf_d
      WHERE sf_d.url = img.url AND sf_d."imageId" <> img.id
        AND (sf_d."csamReview" OR EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(sf_d."imageId")::bigint]
  ))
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
    EXISTS (SELECT 1 FROM "Image" rl_i WHERE rl_i.url = img."url" AND EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(rl_i.id)::bigint]
  ))
    OR EXISTS (
      SELECT 1 FROM "ImageCdnModeratorDelete" rl_d
      WHERE rl_d.url = img."url" AND EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(rl_d."imageId")::bigint]
  )
    )
    OR EXISTS (
      SELECT 1 FROM "Image" rl_p
      WHERE rl_p.url = img."url" AND rl_p."pHash" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "Image" rl_x
        WHERE rl_x."pHash" = rl_p."pHash" AND EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(rl_x.id)::bigint]
  )
        OFFSET 0
      )
    )
  ) and not exists (select 1 as "one" from "ImageResourceNew" as "irn" inner join "ModelVersion" as "mv" on "mv"."id" = "irn"."modelVersionId" inner join "Model" as "m" on "m"."id" = "mv"."modelId" where "irn"."imageId" = "img"."id" and ("m"."minor" = true or "m"."poi" = true)) and not exists (select 1 as "one" from "TextScanHold" as "t" where "t"."status" = 'Pending' and (("t"."entityType" = 'Image' and "t"."entityId" = "img"."id") or ("t"."entityType" = 'Post' and "t"."entityId" = "img"."postId"))) and not exists (select 1 as "one" from "ScanLabelItem" as "si" where "si"."imageId" = "img"."id" and (exists (select 1 as "one" from "ScanLabelFlag" as "sf" where "sf"."itemId" = "si"."id" and sf.snapshot ->> 'minorDetected' = 'true') or exists (select 1 as "one" from "ScanLabelVote" as "sv" where "sv"."itemId" = "si"."id" and ("sv"."reason" = 'school-nsfw' or "sv"."reason" like 'minor-%')))) and (("img"."nsfwLevel" != 0 and "img"."nsfwLevel" < 4) or not exists (select 1 as "one" from "TagsOnImageDetails" as "st" where "st"."imageId" = "img"."id" and "st"."tagId" in (5351, 306619, 154326, 161829, 163032) and "st"."disabled" = false)) and NOT (img."pHash" IS NOT NULL AND (
    EXISTS (SELECT 1 FROM "BlockedImage" ht_h WHERE ht_h.hash = img."pHash" AND ht_h.reason = 'CSAM')
    OR EXISTS (
      SELECT 1 FROM "Image" ht_t
      WHERE ht_t."pHash" = img."pHash" AND (
        ht_t."needsReview" = 'csam'
        OR (ht_t."blockedFor" ILIKE '%csam%' AND EXISTS (
      SELECT 1 FROM unnest(string_to_array(ht_t."blockedFor", ',')) AS mw_reason(value)
      WHERE lower(btrim(mw_reason.value)) = 'csam'
    ))
        OR (ht_t."userId" <> -1 AND ht_t."userId" = ANY(ARRAY(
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
        )))
        OR EXISTS (
    SELECT 1 FROM "CsamReport" lp_r WHERE csam_report_listed_ids(lp_r.images) @> ARRAY[(ht_t.id)::bigint]
  )
        OR EXISTS (
          SELECT 1 FROM "ScanLabelItem" ht_si
          WHERE ht_si."imageId" = ht_t.id AND (
            ht_si."voidReason" = 'csam-hold'
        OR EXISTS (
          SELECT 1 FROM "ScanLabelFlag" sf WHERE sf."itemId" = ht_si.id AND sf.snapshot ->> 'csam' = 'true'
        )
        OR EXISTS (
          SELECT 1 FROM "ScanLabelVote" sv WHERE sv."itemId" = ht_si.id AND sv.reason = 'csam-realistic'
        )
          )
        )
      )
      OFFSET 0
    )
  )) and NOT (EXISTS (SELECT 1 FROM "Post" ph_p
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
  , false)
  AND COALESCE(
-- generated: labelStoreImageFlagsSql
("img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and ("img"."needsReview" is null or "img"."needsReview" not in ('minor', 'poi')) and (img.metadata ->> 'accountDeletionPriorNeedsReview' is null or img.metadata ->> 'accountDeletionPriorNeedsReview' not in ('minor', 'poi')))
-- end generated
  , false) AS "notHeld"
FROM public."Image" img;
RESET search_path;

ALTER FUNCTION label_store.v3_allowed_owner(INTEGER) SET jit = off;
ALTER FUNCTION label_store.v3_allowed(INTEGER) SET jit = off;
ALTER FUNCTION label_store.v3_owner_media_held(INTEGER) SET jit = off;
ALTER FUNCTION label_store.v3_text_held(TEXT, TEXT) SET jit = off;
ALTER FUNCTION label_store.v3_subject_allowed(TEXT, TEXT) SET jit = off;
ALTER FUNCTION label_store.v3_route(TEXT, TEXT) SET jit = off;
ALTER FUNCTION label_store.v3_subject_page(BIGINT, INTEGER) SET jit = off;

COMMIT;
