-- Mod v3 shadow producers: what they need from the label store before the first one writes.
--
-- - label_store.v3_allowed(image), v3_allowed_owner(user) and v3_subject_allowed(type, id): the one allow-list every
--   V3 producer, the sweep and the moderator Lab call. False, never NULL, when any leg is unknown.
-- - label_store.subject_owner(type, id): the owner of every subject type V3 writes, so submit_prediction stores an
--   ownerHash for each and erase_owner reaches them.
-- - label_store.delete_predictions(sourceRef, limit) and delete_v3_subject_predictions(type, ids): delete V3
--   predictions (questions 'v3.%' only) in batches of at most 5000, with their change rows, and re-run consensus.
-- - predictions_feed and changes_feed leave out V3 questions.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20271231210400. Re-runnable.
-- CREATE OR REPLACE keeps the owner and grants of submit_prediction and of the two views. The new routines are
-- revoked from PUBLIC below and granted by the apply package, per environment: to the main app's role, EXECUTE on
-- v3_subject_allowed, delete_v3_subject_predictions, v3_subject_page, delete_expired_v3_predictions and
-- v3_erased_page (the producers and the nightly sweep); to the moderator app's role, EXECUTE on v3_allowed.
-- delete_predictions is for an operator running the undo.
--
-- The two indexes at the end are CONCURRENTLY: run them outside a transaction, after the rest.

-- An integer id from a text subject id, or NULL when it is not one.
CREATE OR REPLACE FUNCTION label_store.int_id(p_text TEXT)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_text ~ '^[0-9]{1,10}$' AND p_text::bigint <= 2147483647 THEN p_text::integer END
$$;

-- The user who owns a subject, or NULL when the type is not one V3 writes or the row is gone. A training_entry id is
-- '<ModelFile.id>:<hash of the entry path>'.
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
-- label-store.v3.behavior.test.ts pins this list to it). An unknown or deleted user is not allowed.
CREATE OR REPLACE FUNCTION label_store.v3_allowed_owner(p_user_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE((
    SELECT u."deletedAt" IS NULL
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

-- An image V3 may score: not excluded by the site's CSAM rule (image_excluded, which also covers images sharing its
-- file), not minor-flagged, acceptable-minor or POI, and its owner allowed.
CREATE OR REPLACE FUNCTION label_store.v3_allowed(p_image_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT COALESCE((
    SELECT NOT label_store.image_excluded(i."id")
      -- The minor legs, one clause.
      AND NOT (i."minor" OR i."acceptableMinor" OR i."needsReview" IS NOT DISTINCT FROM 'minor')
      AND NOT (i."poi" OR i."needsReview" IS NOT DISTINCT FROM 'poi')
      AND label_store.v3_allowed_owner(i."userId")
    FROM public."Image" i
    WHERE i."id" = p_image_id
  ), false)
$$;

-- Any subject V3 may score or keep: an image by v3_allowed, every other type by its owner. False, never NULL.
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
  END, false)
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

-- One page of subjects holding V3 predictions, by id after p_after, with whether each is still allowed.
CREATE OR REPLACE FUNCTION label_store.v3_subject_page(p_after BIGINT, p_limit INTEGER)
RETURNS TABLE ("id" BIGINT, "subjectType" TEXT, "subjectId" TEXT, "allowed" BOOLEAN)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT s."id", s."subjectType", s."subjectId", label_store.v3_subject_allowed(s."subjectType", s."subjectId")
  FROM label_store.subject s
  WHERE s."id" IN (
    SELECT DISTINCT p."subjectId" FROM label_store.prediction p
    WHERE p."question" LIKE 'v3.%' AND p."subjectId" > p_after
    ORDER BY 1 LIMIT least(greatest(p_limit, 0), 5000)
  )
  ORDER BY s."id"
$$;

-- Deletes up to 5000 V3 predictions made before p_before; loop until it returns 0.
CREATE OR REPLACE FUNCTION label_store.delete_expired_v3_predictions(p_before TIMESTAMPTZ)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT label_store.delete_v3_predictions(ARRAY(
    SELECT p."id" FROM label_store.prediction p
    WHERE p."question" LIKE 'v3.%' AND p."predictedAt" < p_before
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
-- a V3 question refused on a subject the allow-list refuses, whoever the caller.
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
  IF p_question LIKE 'v3.%' AND NOT label_store.v3_subject_allowed(p_subject_type, p_subject_id) THEN
    RAISE EXCEPTION 'submit_prediction: V3 subject not allowed';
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
  label_store.v3_allowed(INTEGER),
  label_store.v3_subject_allowed(TEXT, TEXT),
  label_store.delete_v3_predictions(BIGINT[]),
  label_store.delete_predictions(TEXT, INTEGER),
  label_store.delete_v3_subject_predictions(TEXT, TEXT[]),
  label_store.v3_subject_page(BIGINT, INTEGER),
  label_store.delete_expired_v3_predictions(TIMESTAMPTZ),
  label_store.v3_erased_page(TIMESTAMPTZ, TEXT, TEXT, INTEGER)
FROM PUBLIC;

-- Run outside a transaction. All three are empty until a V3 producer writes. The sweep pages V3 subjects by the
-- first and finds expired predictions by the second; delete_v3_predictions finds change rows by the third.
CREATE INDEX CONCURRENTLY IF NOT EXISTS prediction_v3_subject_idx
  ON label_store.prediction ("subjectId") WHERE "question" LIKE 'v3.%';
CREATE INDEX CONCURRENTLY IF NOT EXISTS prediction_v3_age_idx
  ON label_store.prediction ("predictedAt") WHERE "question" LIKE 'v3.%';
CREATE INDEX CONCURRENTLY IF NOT EXISTS change_v3_ref_idx
  ON label_store.change ("refId") WHERE "kind" = 'prediction' AND "question" LIKE 'v3.%';
