-- Mod v3 shadow producers: what they need from the label store before the first one writes.
--
-- - label_store.v3_route(type, id): 'general' or 'restricted', the one router every V3 producer, the sweep and the
--   moderator Lab call. Only 'general' is written; anything else, unknown or NULL included, is restricted. Its legs
--   are v3_allowed(image), v3_allowed_owner(user), v3_owner_media_held(user), v3_text_held(type, id) and
--   v3_subject_allowed(type, id). Article, challenge, crucible and storyline text routes general only once scanned. Images
--   are judged by the site's held-media rule through the views label_store.v3_image_held and v3_image_allowed, which
--   no role but their owner may read: grant nothing on them.
-- - label_store.subject_owner(type, id): the owner of every subject type V3 writes, so submit_prediction stores an
--   ownerHash for each and erase_owner reaches them.
-- - label_store.delete_predictions(sourceRef, limit) and delete_v3_subject_predictions(type, ids): delete V3
--   predictions (questions 'v3.%' only) in batches of at most 5000, with their change rows, and re-run consensus.
-- - predictions_feed and changes_feed leave out V3 questions.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20271231210400. Re-runnable.
-- CREATE OR REPLACE keeps the owner and grants of submit_prediction. The new routines are revoked from PUBLIC below
-- and granted by the apply package, per environment: to the main app's role, EXECUTE on v3_route,
-- delete_v3_subject_predictions, v3_subject_page, delete_expired_v3_predictions and v3_erased_page (the producers and
-- the nightly sweep); to the moderator app's role, EXECUTE on v3_route. delete_predictions is for an operator running
-- the undo. The two views and every other routine here lose any grant but their owner's, default privileges included.
-- After the grants, check that only the owner and superusers hold anything more:
--   SELECT r.rolname, o.obj FROM pg_roles r, (VALUES ('label_store.v3_image_held'), ('label_store.v3_image_allowed')) o(obj)
--   WHERE has_table_privilege(r.oid, o.obj, 'SELECT');
--   SELECT r.rolname, p.oid::regprocedure FROM pg_roles r, pg_proc p
--   WHERE p.pronamespace = 'label_store'::regnamespace AND has_function_privilege(r.oid, p.oid, 'EXECUTE')
--     AND (p.proname LIKE 'v3\_%' OR p.proname LIKE 'delete\_%' OR p.proname IN ('int_id', 'subject_owner'));
--
-- The three indexes at the end are CONCURRENTLY: run them outside a transaction, after the rest.

-- An integer id from a text subject id, or NULL when it is not one.
CREATE OR REPLACE FUNCTION label_store.int_id(p_text TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_text ~ '^[0-9]{1,10}$' AND p_text::bigint <= 2147483647 THEN p_text::integer END
$$;

-- The user who owns a subject, or NULL when the type is not one V3 writes or the row is gone. A training_entry id is
-- '<ModelFile.id>:<blob id of the entry>' (from its AIR; no path text).
CREATE OR REPLACE FUNCTION label_store.subject_owner(p_subject_type TEXT, p_subject_id TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
DECLARE
  v_id INTEGER := label_store.int_id(
    CASE WHEN p_subject_type = 'training_entry' THEN split_part(p_subject_id, ':', 1) ELSE p_subject_id END
  );
BEGIN
  IF v_id IS NULL THEN
    RETURN NULL;
  END IF;
  -- One statement per type, so a type's table is read only for that type.
  IF p_subject_type = 'image' THEN
    RETURN (SELECT "userId" FROM public."Image" WHERE "id" = v_id);
  ELSIF p_subject_type = 'training_entry' THEN
    RETURN (
      SELECT m."userId" FROM public."ModelFile" f
      JOIN public."ModelVersion" v ON v."id" = f."modelVersionId"
      JOIN public."Model" m ON m."id" = v."modelId"
      WHERE f."id" = v_id
    );
  ELSIF p_subject_type = 'model_text' THEN
    RETURN (SELECT "userId" FROM public."Model" WHERE "id" = v_id);
  ELSIF p_subject_type = 'article_text' THEN
    RETURN (SELECT "userId" FROM public."Article" WHERE "id" = v_id);
  ELSIF p_subject_type = 'bounty_text' THEN
    RETURN (SELECT "userId" FROM public."Bounty" WHERE "id" = v_id);
  ELSIF p_subject_type = 'challenge_text' THEN
    RETURN (SELECT "createdById" FROM public."Challenge" WHERE "id" = v_id);
  ELSIF p_subject_type = 'crucible_text' THEN
    RETURN (SELECT "userId" FROM public."Crucible" WHERE "id" = v_id);
  ELSIF p_subject_type = 'collection_text' THEN
    RETURN (SELECT "userId" FROM public."Collection" WHERE "id" = v_id);
  ELSIF p_subject_type = 'storyline_text' THEN
    RETURN (SELECT "userId" FROM public."Storyline" WHERE "id" = v_id);
  ELSIF p_subject_type = 'comic_text' THEN
    RETURN (SELECT "userId" FROM public."ComicProject" WHERE "id" = v_id);
  ELSIF p_subject_type = 'model3d_text' THEN
    RETURN (SELECT "userId" FROM public."Model3D" WHERE "id" = v_id);
  END IF;
  RETURN NULL;
END;
$$;

-- The owner legs: a CSAM report naming the user (as its subject or as details.secondaryUserId), and a ban whose
-- reason code is missing or one of BAN_REASONS_ALWAYS_REMOVING_MEDIA (packages/civitai-shared/src/held-url.ts;
-- label-store.v3.behavior.test.ts pins this list to it). An unknown or deleted user is not allowed, nor the placeholder
-- owner -1 a deleted account hands its models to (its subjects' ownerHash would escape erase_owner).
CREATE OR REPLACE FUNCTION label_store.v3_allowed_owner(p_user_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE((
    SELECT u."deletedAt" IS NULL AND u."id" <> -1
      AND NOT (u."bannedAt" IS NOT NULL AND COALESCE(
        u."meta" #>> '{banDetails,reasonCode}' IN ('SexualMinor', 'SexualMinorGenerator', 'SexualMinorTraining'),
        true
      ))
      -- Two EXISTS, each matching one CsamReport index; secondaryUserId compares as text, the form indexed.
      AND NOT EXISTS (SELECT 1 FROM public."CsamReport" c WHERE c."userId" = p_user_id)
      AND NOT EXISTS (
        SELECT 1 FROM public."CsamReport" c WHERE c."details" ->> 'secondaryUserId' = p_user_id::text
      )
    FROM public."User" u
    WHERE u."id" = p_user_id
  ), false)
$$;

-- Images V3 may score by the site's held-media rule: the generated labelStoreHeldSql and labelStoreImageFlagsSql
-- (apps/knights/src/lib/server/image-gate.ts), the same SQL training_examples reads. label-store-flags.test.ts fails if
-- this copy differs: regenerate it rather than editing it here. Created here so its names bind to public now, not at
-- call time under a definer's search_path; the SET below binds them to public whatever the applier's search_path.
-- Readable by its owner only: it lists held images.
SET search_path = pg_catalog, public, pg_temp;
CREATE OR REPLACE VIEW label_store.v3_image_held AS
SELECT img."id" AS "imageId",
  COALESCE(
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
  , false)
  AND COALESCE(
-- generated: labelStoreImageFlagsSql
("img"."acceptableMinor" = false and "img"."poi" = false and "img"."minor" = false and ("img"."needsReview" is null or "img"."needsReview" not in ('minor', 'poi')) and (img.metadata ->> 'accountDeletionPriorNeedsReview' is null or img.metadata ->> 'accountDeletionPriorNeedsReview' not in ('minor', 'poi')))
-- end generated
  , false) AS "notHeld"
FROM public."Image" img;

-- An image V3 may score: scanned, not excluded by the site's CSAM rule (image_excluded), not held by the site's
-- held-media rule (v3_image_held), its owner allowed, and no image sharing its url held or unscanned. A view, so the sweep judges a page of images in one
-- statement and the rule's report sets are read once per page; v3_allowed reads one row. Owner-only, like
-- v3_image_held.
CREATE OR REPLACE VIEW label_store.v3_image_allowed AS
SELECT i."id" AS "imageId",
  COALESCE(
    i."ingestion" = 'Scanned'
      AND h."notHeld"
      AND NOT label_store.image_excluded(i."id")
      AND label_store.v3_allowed_owner(i."userId")
      -- The bytes are read by url, which images share: any twin on it that is held, or not yet scanned, holds this
      -- one too.
      AND NOT EXISTS (
        SELECT 1 FROM public."Image" t
        JOIN label_store.v3_image_held th ON th."imageId" = t."id"
        WHERE t."url" = i."url" AND t."id" <> i."id"
          AND (t."ingestion" = 'Scanned' AND th."notHeld") IS NOT TRUE
      ),
    false
  ) AS "allowed"
FROM public."Image" i
JOIN label_store.v3_image_held h ON h."imageId" = i."id";
RESET search_path;

CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE((SELECT a."allowed" FROM label_store.v3_image_allowed a WHERE a."imageId" = p_image_id), false)
$$;

-- A model or version taken down as a minor: a minor unpublish reason (MINOR_UNPUBLISH_REASONS,
-- packages/civitai-shared/src/held-url.ts), or a violation take-down whose reason is missing or not a string.
CREATE OR REPLACE FUNCTION label_store.v3_unpublished_minor(p_status TEXT, p_meta JSONB)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE(
    p_meta ->> 'unpublishedReason' IN ('mature-underage', 'photo-real-underage')
      OR (p_status = 'UnpublishedViolation' AND jsonb_typeof(p_meta -> 'unpublishedReason') IS DISTINCT FROM 'string'),
    false
  )
$$;

-- An owner whose media the site holds: any image under CSAM review, blocked for CSAM, or listed on a CsamReport, the
-- image legs of trainingDataOwnerRestrictedSql (src/server/services/training-data-restricted.service.ts). Judges every
-- subject but an image, which the held-media rule judges itself. The listing is CSAM_REPORT_LISTED_IMAGE_IDS_SQL
-- (held-media.ts); label-store.v3.behavior.test.ts pins it.
CREATE OR REPLACE FUNCTION label_store.v3_owner_media_held(p_user_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT p_user_id IS NULL
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = p_user_id AND ti."needsReview" = 'csam')
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = p_user_id AND ti."blockedFor" = 'CSAM')
    OR p_user_id IN (
      SELECT ri."userId" FROM (SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM "CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL) l
      JOIN "Image" ri ON ri.id = CASE WHEN l.id ~ '^[0-9]{1,9}$' THEN l.id::int END
    )
$$;

-- A text or training subject held by its own state: a live CSAM text hold on the entity, or, for a model's text or a
-- training entry, a live CSAM text hold on the model, a model marked minor, poi or tosViolation, a training run in
-- review or denied (training entries), or a
-- model or, for a training entry, its version (for a model's text, any of its versions) taken down as a minor
-- (v3_unpublished_minor). A missing model, version
-- or file is held. The hold test is liveCsamTextHoldText('h') from held-url.ts; label-store.v3.behavior.test.ts pins
-- it. Comic and Model3D text have no text-scan hold type: their flags and owner legs only.
CREATE OR REPLACE FUNCTION label_store.v3_text_held(p_subject_type TEXT, p_subject_id TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
DECLARE
  v_id INTEGER := label_store.int_id(
    CASE WHEN p_subject_type = 'training_entry' THEN split_part(p_subject_id, ':', 1) ELSE p_subject_id END
  );
  v_entity TEXT := CASE p_subject_type
    WHEN 'model_text' THEN 'Model' WHEN 'article_text' THEN 'Article' WHEN 'bounty_text' THEN 'Bounty'
    WHEN 'challenge_text' THEN 'Challenge' WHEN 'crucible_text' THEN 'Crucible'
    WHEN 'collection_text' THEN 'Collection' WHEN 'storyline_text' THEN 'Storyline' END;
  v_model INTEGER;
  v_version_held BOOLEAN;
  v_clean BOOLEAN;
BEGIN
  IF v_id IS NULL THEN
    RETURN true;
  END IF;
  -- The entity's own flags, as a model's below: a row marked minor, poi or tosViolation, text not yet Scanned
  -- (unscanned text is restricted, as an unscanned image is), or no row at all. One statement per type, so each
  -- is planned only when its type is judged.
  IF p_subject_type = 'article_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Article" e
      WHERE e."id" = v_id AND e."tosViolation" IS FALSE AND e."ingestion"::text = 'Scanned');
  ELSIF p_subject_type = 'bounty_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Bounty" e WHERE e."id" = v_id AND e."poi" IS FALSE);
  ELSIF p_subject_type = 'challenge_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Challenge" e WHERE e."id" = v_id AND e."ingestion"::text = 'Scanned');
  ELSIF p_subject_type = 'crucible_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Crucible" e
      WHERE e."id" = v_id AND e."ingestion"::text = 'Scanned' AND e."takenDownAt" IS NULL);
  ELSIF p_subject_type = 'storyline_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Storyline" e
      WHERE e."id" = v_id AND e."minorByScan" IS FALSE AND e."tosViolation" IS FALSE
        -- The title scan's rating is 0 until it runs; a moderator's rating stands in for it.
        AND (e."nsfwLevel" <> 0 OR e."moderatorNsfwLevel" IS NOT NULL));
  ELSIF p_subject_type = 'comic_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."ComicProject" e
      WHERE e."id" = v_id AND e."tosViolation" IS FALSE AND e."status"::text <> 'Deleted');
  ELSIF p_subject_type = 'model3d_text' THEN
    v_clean := EXISTS (SELECT 1 FROM public."Model3D" e
      WHERE e."id" = v_id AND e."minor" IS FALSE AND e."poi" IS FALSE AND e."tosViolation" IS FALSE
        AND e."deletedAt" IS NULL);
  END IF;
  IF v_clean IS FALSE THEN
    RETURN true;
  END IF;
  IF p_subject_type = 'model_text' THEN
    v_model := v_id;
  ELSIF p_subject_type = 'training_entry' THEN
    -- A training run held for review (Paused) or denied by a moderator, or any image posted to the version under
    -- review, blocked or failed to ingest, holds its entries, as trainingDataContentRestrictedSql
    -- (src/server/services/training-data-restricted.service.ts) holds its dataset.
    SELECT v."modelId", label_store.v3_unpublished_minor(v."status"::text, v."meta")
        OR COALESCE(v."trainingStatus"::text IN ('Paused', 'Denied'), false)
        OR EXISTS (
          SELECT 1 FROM public."Post" hp JOIN public."Image" hi ON hi."postId" = hp."id"
          WHERE hp."modelVersionId" = v."id"
            AND (hi."needsReview" IS NOT NULL OR hi."blockedFor" IS NOT NULL OR hi."ingestion"::text = 'Blocked')
        )
    INTO v_model, v_version_held
    FROM public."ModelFile" f JOIN public."ModelVersion" v ON v."id" = f."modelVersionId"
    WHERE f."id" = v_id;
    IF v_model IS NULL OR v_version_held IS NOT FALSE THEN
      RETURN true;
    END IF;
  END IF;
  RETURN EXISTS (
      SELECT 1 FROM public."TextScanHold" h
      WHERE h."entityType" = v_entity AND h."entityId" = v_id
        AND (h.label = 'csam' AND h.status IN ('Pending', 'Confirmed'))
    )
    OR (v_model IS NOT NULL AND (
      EXISTS (
        SELECT 1 FROM public."TextScanHold" h
        WHERE h."entityType" = 'Model' AND h."entityId" = v_model
          AND (h.label = 'csam' AND h.status IN ('Pending', 'Confirmed'))
      )
      OR NOT EXISTS (
        SELECT 1 FROM public."Model" m
        WHERE m."id" = v_model AND m."minor" IS FALSE AND m."poi" IS FALSE AND m."tosViolation" IS FALSE
          AND m."deletedAt" IS NULL
          AND NOT label_store.v3_unpublished_minor(m."status"::text, m."meta")
      )
    ))
    -- A model's text describes what its versions show: any version taken down as a minor holds it.
    OR (p_subject_type = 'model_text' AND EXISTS (
      SELECT 1 FROM public."ModelVersion" v
      WHERE v."modelId" = v_model AND label_store.v3_unpublished_minor(v."status"::text, v."meta")
    ));
END;
$$;

-- Any subject V3 may score or keep: an image by v3_allowed, every other type by its owner and its own holds. False,
-- never NULL.
CREATE OR REPLACE FUNCTION label_store.v3_subject_allowed(p_subject_type TEXT, p_subject_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE(CASE
    WHEN p_subject_type = 'image' THEN label_store.v3_allowed(label_store.int_id(p_subject_id))
    ELSE label_store.v3_allowed_owner(label_store.subject_owner(p_subject_type, p_subject_id))
      AND NOT label_store.v3_owner_media_held(label_store.subject_owner(p_subject_type, p_subject_id))
      AND NOT label_store.v3_text_held(p_subject_type, p_subject_id)
  END, false)
$$;

-- Where V3 may put a subject's scores: 'general' (label_store and the V3 ClickHouse table) or 'restricted'. In F,
-- restricted means not written at all. Callers treat any value but 'general' as restricted, so a class added later
-- fails closed. Unknown, missing or NULL is restricted.
CREATE OR REPLACE FUNCTION label_store.v3_route(p_subject_type TEXT, p_subject_id TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT CASE WHEN label_store.v3_subject_allowed(p_subject_type, p_subject_id) IS TRUE
    THEN 'general' ELSE 'restricted' END
$$;

-- Deletes the V3 predictions among p_ids (at most 5000), their change rows, and re-runs consensus for each subject
-- and question they touched. Returns the number deleted.
CREATE OR REPLACE FUNCTION label_store.delete_v3_predictions(p_ids BIGINT[])
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
DECLARE
  v_ids       BIGINT[];
  v_subjects  BIGINT[];
  v_questions TEXT[];
  v_versions  INTEGER[];
  v_pair      RECORD;
BEGIN
  IF cardinality(p_ids) > 5000 THEN
    RAISE EXCEPTION 'delete_v3_predictions: at most 5000 ids per call, got %', cardinality(p_ids);
  END IF;
  WITH gone AS (
    DELETE FROM label_store.prediction p
    WHERE p."id" = ANY(p_ids) AND p."question" LIKE 'v3.%'
    RETURNING p."id", p."subjectId", p."question", p."questionVersion"
  )
  SELECT array_agg("id"), array_agg("subjectId"), array_agg("question"), array_agg("questionVersion")
  INTO v_ids, v_subjects, v_questions, v_versions
  FROM gone;
  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;

  DELETE FROM label_store.change c
  WHERE c."kind" = 'prediction' AND c."question" LIKE 'v3.%' AND c."refId" = ANY(v_ids);

  -- A separate statement from the delete, so consensus reads the predictions that remain.
  FOR v_pair IN
    SELECT DISTINCT t.s, t.q, t.v FROM unnest(v_subjects, v_questions, v_versions) AS t(s, q, v)
  LOOP
    PERFORM label_store.refresh_consensus(v_pair.s, v_pair.q, v_pair.v);
  END LOOP;
  RETURN cardinality(v_ids);
END;
$$;

-- The undo for one producer run: p_source_ref as the producer submitted it (submit_prediction stores it prefixed
-- 'pipeline:'). Deletes at most p_limit (1-5000) rows per call; loop until it returns 0.
CREATE OR REPLACE FUNCTION label_store.delete_predictions(p_source_ref TEXT, p_limit INTEGER DEFAULT 5000)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
BEGIN
  IF p_source_ref IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 5000 THEN
    RAISE EXCEPTION 'delete_predictions: a source ref and a limit of 1-5000 are required';
  END IF;
  RETURN label_store.delete_v3_predictions(ARRAY(
    SELECT p."id" FROM label_store.prediction p
    WHERE p."sourceRef" = 'pipeline:' || p_source_ref AND p."question" LIKE 'v3.%'
    LIMIT p_limit
  ));
END;
$$;

-- The sweep's delete: V3 predictions on the given subjects, at most 5000 per call; loop until it returns 0.
CREATE OR REPLACE FUNCTION label_store.delete_v3_subject_predictions(p_subject_type TEXT, p_subject_ids TEXT[])
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
BEGIN
  IF p_subject_type IS NULL OR cardinality(p_subject_ids) > 5000 THEN
    RAISE EXCEPTION 'delete_v3_subject_predictions: a subject type and at most 5000 subject ids are required';
  END IF;
  RETURN label_store.delete_v3_predictions(ARRAY(
    SELECT p."id" FROM label_store.subject s
    JOIN label_store.prediction p ON p."subjectId" = s."id"
    WHERE s."subjectType" = p_subject_type AND s."subjectId" = ANY(p_subject_ids) AND p."question" LIKE 'v3.%'
    LIMIT 5000
  ));
END;
$$;

-- The nightly sweep's reads, as routines so the app's role needs no SELECT on prediction or erased_subject.

-- One page of subjects holding V3 predictions, by id after p_after, with each one's route now.
CREATE OR REPLACE FUNCTION label_store.v3_subject_page(p_after BIGINT, p_limit INTEGER)
RETURNS TABLE ("id" BIGINT, "subjectType" TEXT, "subjectId" TEXT, "route" TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT s."id", s."subjectType", s."subjectId",
    CASE WHEN s."subjectType" <> 'image' THEN label_store.v3_route(s."subjectType", s."subjectId")
      WHEN a."allowed" IS TRUE THEN 'general' ELSE 'restricted' END
  FROM label_store.subject s
  -- The same rule as v3_route, joined so a page of images is one statement.
  LEFT JOIN label_store.v3_image_allowed a
    ON s."subjectType" = 'image' AND a."imageId" = label_store.int_id(s."subjectId")
  WHERE s."id" IN (
    SELECT DISTINCT p."subjectId" FROM label_store.prediction p
    WHERE p."question" LIKE 'v3.%' AND p."subjectId" > p_after
    ORDER BY 1 LIMIT least(greatest(p_limit, 0), 5000)
  )
  ORDER BY s."id"
$$;

-- Deletes up to 5000 V3 predictions made before p_before, and never any younger than the 180-day retention; loop
-- until it returns 0.
CREATE OR REPLACE FUNCTION label_store.delete_expired_v3_predictions(p_before TIMESTAMPTZ)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT label_store.delete_v3_predictions(ARRAY(
    SELECT p."id" FROM label_store.prediction p
    WHERE p."question" LIKE 'v3.%' AND p."predictedAt" < least(p_before, now() - interval '180 days')
    LIMIT 5000
  ))
$$;

-- One page of erased subjects of the types V3 writes, erased since p_since, after the (type, id) key.
CREATE OR REPLACE FUNCTION label_store.v3_erased_page(
  p_since TIMESTAMPTZ, p_after_type TEXT, p_after_id TEXT, p_limit INTEGER
)
RETURNS TABLE ("subjectType" TEXT, "subjectId" TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT e."subjectType", e."subjectId" FROM label_store.erased_subject e
  WHERE e."erasedAt" >= p_since
    AND (e."subjectType" = 'image' OR e."subjectType" = 'training_entry' OR e."subjectType" LIKE '%\_text')
    AND (e."subjectType", e."subjectId") > (p_after_type, p_after_id)
  ORDER BY e."subjectType", e."subjectId"
  LIMIT least(greatest(p_limit, 0), 5000)
$$;

-- Same as 20261103120000, with the owner taken from subject_owner for every type V3 writes (it was images only), and
-- a V3 question refused on a subject v3_route does not send to 'general', whoever the caller.
CREATE OR REPLACE FUNCTION label_store.submit_prediction(
  p_subject_type     TEXT,
  p_subject_id       TEXT,
  p_content_hash     TEXT,
  p_question         TEXT,
  p_value            TEXT,
  p_model_ref        TEXT,
  p_source_ref       TEXT,
  p_predicted_at     TIMESTAMPTZ DEFAULT now(),
  p_question_version INTEGER DEFAULT 1,
  p_confidence       REAL DEFAULT NULL,
  p_scores           JSONB DEFAULT NULL,
  p_versions         JSONB DEFAULT NULL,
  p_input_hash       TEXT DEFAULT NULL,
  p_detail           JSONB DEFAULT NULL
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
DECLARE
  v_id BIGINT;
BEGIN
  IF p_subject_type IS NULL OR p_subject_id IS NULL OR p_content_hash IS NULL OR p_question IS NULL
     OR p_value IS NULL OR p_model_ref IS NULL OR p_source_ref IS NULL THEN
    RAISE EXCEPTION 'submit_prediction: subject type, subject id, content hash, question, value, model ref and source ref are required';
  END IF;
  IF p_question LIKE 'v3.%' AND label_store.v3_route(p_subject_type, p_subject_id) IS DISTINCT FROM 'general' THEN
    RAISE EXCEPTION 'submit_prediction: V3 subject is restricted';
  END IF;
  v_id := label_store.put_prediction(
    label_store.upsert_subject(
      p_subject_type, p_subject_id, p_content_hash, NULL, NULL,
      label_store.subject_owner(p_subject_type, p_subject_id)
    ),
    -- Prefixed, so a pipeline cannot take a ref a site producer will write later.
    'pipeline', p_question, p_question_version, p_value, p_model_ref, 'pipeline:' || p_source_ref, p_predicted_at,
    p_confidence, p_scores, p_versions, p_input_hash, p_detail
  );
  IF p_subject_type = 'image' AND p_subject_id ~ '^[0-9]{1,10}$' THEN
    IF p_subject_id::bigint <= 2147483647 THEN
      IF label_store.image_excluded(p_subject_id::integer) THEN
        PERFORM label_store.exclude('image', p_subject_id, 'safety');
      END IF;
    END IF;
  END IF;
  RETURN v_id;
END;
$$;

-- V3 questions stay out of the feeds: a shadow head's guesses are not a judgement for any reader of them.
CREATE OR REPLACE VIEW label_store.predictions_feed WITH (security_barrier) AS
SELECT
  p."id", p."subjectId", s."subjectType", s."subjectId" AS "siteId", s."contentHash", s."pHash",
  p."family", p."question", p."questionVersion", p."value", p."confidence", p."scores", p."modelRef",
  p."versions", p."inputHash", p."detail", p."sourceRef", p."predictedAt", p."recordedAt",
  s."excludedAt" IS NOT NULL AS "excluded"
FROM label_store.prediction p
JOIN label_store.subject s ON s."id" = p."subjectId"
WHERE p."question" NOT LIKE 'v3.%';

CREATE OR REPLACE VIEW label_store.changes_feed WITH (security_barrier) AS
SELECT "txid", "id", "kind", "subjectId", "question", "questionVersion", "refId", "at"
FROM label_store.change
WHERE "txid" < pg_snapshot_xmin(pg_current_snapshot())::text::bigint
  AND ("question" IS NULL OR "question" NOT LIKE 'v3.%');

REVOKE EXECUTE ON FUNCTION
  label_store.int_id(TEXT),
  label_store.subject_owner(TEXT, TEXT),
  label_store.v3_allowed_owner(INTEGER),
  label_store.v3_owner_media_held(INTEGER),
  label_store.v3_allowed(INTEGER),
  label_store.v3_unpublished_minor(TEXT, JSONB),
  label_store.v3_text_held(TEXT, TEXT),
  label_store.v3_subject_allowed(TEXT, TEXT),
  label_store.v3_route(TEXT, TEXT),
  label_store.delete_v3_predictions(BIGINT[]),
  label_store.delete_predictions(TEXT, INTEGER),
  label_store.delete_v3_subject_predictions(TEXT, TEXT[]),
  label_store.v3_subject_page(BIGINT, INTEGER),
  label_store.delete_expired_v3_predictions(TIMESTAMPTZ),
  label_store.v3_erased_page(TIMESTAMPTZ, TEXT, TEXT, INTEGER)
FROM PUBLIC;

-- REVOKE ... FROM PUBLIC does not undo a grant that default privileges gave a role. The two views and the routines
-- the apply package grants nothing on lose every grant but their owner's.
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT format('TABLE %s', c.oid::regclass) AS obj, a.grantee
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid IN ('label_store.v3_image_held'::regclass, 'label_store.v3_image_allowed'::regclass)
      AND a.grantee <> c.relowner
    UNION
    SELECT format('FUNCTION %s', f.oid::regprocedure), a.grantee
    FROM pg_proc f, aclexplode(f.proacl) a
    WHERE f.oid IN (
        'label_store.int_id(text)'::regprocedure, 'label_store.subject_owner(text, text)'::regprocedure,
        'label_store.v3_allowed_owner(integer)'::regprocedure, 'label_store.v3_allowed(integer)'::regprocedure,
        'label_store.v3_unpublished_minor(text, jsonb)'::regprocedure,
        'label_store.v3_owner_media_held(integer)'::regprocedure,
        'label_store.v3_text_held(text, text)'::regprocedure, 'label_store.v3_subject_allowed(text, text)'::regprocedure,
        'label_store.delete_v3_predictions(bigint[])'::regprocedure,
        'label_store.delete_predictions(text, integer)'::regprocedure
      )
      AND a.grantee <> f.proowner
  LOOP
    EXECUTE format('REVOKE ALL ON %s FROM %s CASCADE', r.obj,
      CASE WHEN r.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(r.grantee)) END);
  END LOOP;
END;
$$;

-- Run outside a transaction. All three are empty until a V3 producer writes. The sweep pages V3 subjects by the
-- first and finds expired predictions by the second; delete_v3_predictions finds change rows by the third.
CREATE INDEX CONCURRENTLY IF NOT EXISTS prediction_v3_subject_idx
  ON label_store.prediction ("subjectId") WHERE "question" LIKE 'v3.%';
CREATE INDEX CONCURRENTLY IF NOT EXISTS prediction_v3_age_idx
  ON label_store.prediction ("predictedAt") WHERE "question" LIKE 'v3.%';
CREATE INDEX CONCURRENTLY IF NOT EXISTS change_v3_ref_idx
  ON label_store.change ("refId") WHERE "kind" = 'prediction' AND "question" LIKE 'v3.%';
