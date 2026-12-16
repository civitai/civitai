-- "CsamReportListedImage": one row per (report, image id) that a CsamReport's "images" lists, kept by triggers on
-- "CsamReport", so readers probe an index instead of expanding every report's "images" JSON on each execution.
-- csam_report_image_listings is the one definition of what a report lists (held-media.ts readers read the table it fills).
--
-- Nothing but the triggers writes the table: a direct write raises (BEFORE row guard at trigger depth 1), TRUNCATE
-- always raises, and every trigger here is ENABLE ALWAYS, so a session in replica mode still syncs and still hits the
-- guards. The sync trigger never raises on any "images" value: a non-array lists nothing, duplicate and mixed-form
-- listings collapse, and the unique key hashes the id so an oversized one still fits an index entry.
--
-- Apply MANUALLY, per environment, as the owner of "CsamReport", in one transaction (it is one: BEGIN ... COMMIT).
-- lock_timeout keeps report filings from queueing behind the lock; on a timeout the whole migration rolls back and
-- is re-run, never a filing. After it commits, the release check in the PR (set equality both ways and
-- tgenabled = 'A' on the four triggers) must read clean.

BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE public."CsamReport" IN SHARE ROW EXCLUSIVE MODE;

-- The image ids a report's "images" lists, as text: an object element's "id", a scalar element's text. A non-array
-- lists nothing; a null id lists nothing. No SET search_path, so the planner can inline it.
CREATE FUNCTION public.csam_report_image_listings(images JSONB)
RETURNS SETOF TEXT
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT DISTINCT x.id FROM (
    SELECT CASE pg_catalog.jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM pg_catalog.jsonb_array_elements(
      CASE WHEN pg_catalog.jsonb_typeof(images) = 'array' THEN images ELSE '[]'::jsonb END
    ) le
  ) x
  WHERE x.id IS NOT NULL
$$;

-- A fixed-size key for a listed id, so an oversized id still fits an index entry. IMMUTABLE as a wrapper: the
-- database's encoding is fixed, so convert_to (STABLE only because the name could be any encoding) gives one answer.
CREATE FUNCTION public.csam_report_listed_id_key(image_id TEXT)
RETURNS BYTEA
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
STRICT
AS $$ SELECT pg_catalog.sha256(pg_catalog.convert_to(image_id, 'UTF8')) $$;

CREATE TABLE public."CsamReportListedImage" (
  "reportId" INTEGER NOT NULL REFERENCES public."CsamReport"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- Exactly the text csam_report_image_listings yields.
  "imageId" TEXT NOT NULL,
  -- The id as a number when it is canonical decimal ("007" is NULL), so "imageIdNum" = "Image".id matches exactly
  -- the rows "Image".id::text = "imageId" matches.
  "imageIdNum" BIGINT GENERATED ALWAYS AS (
    CASE WHEN "imageId" ~ '^(0|-?[1-9][0-9]{0,17})$' THEN "imageId"::bigint END
  ) STORED,
  -- The id as LISTED_IMAGE_IDS_SQL and the per-image probe (csamReportListsImageSql) read it: digits only, at most 18,
  -- so "007" is 7 and "-7" lists nothing.
  "imageIdDigits" BIGINT GENERATED ALWAYS AS (
    CASE WHEN "imageId" ~ '^[0-9]{1,18}$' THEN "imageId"::bigint END
  ) STORED
);

CREATE UNIQUE INDEX "CsamReportListedImage_reportId_imageId_key"
  ON public."CsamReportListedImage" ("reportId", public.csam_report_listed_id_key("imageId"));
CREATE INDEX "CsamReportListedImage_imageIdNum_idx"
  ON public."CsamReportListedImage" ("imageIdNum") WHERE "imageIdNum" IS NOT NULL;
CREATE INDEX "CsamReportListedImage_imageIdDigits_idx"
  ON public."CsamReportListedImage" ("imageIdDigits") WHERE "imageIdDigits" IS NOT NULL;
CREATE INDEX "CsamReportListedImage_imageId_hash_idx"
  ON public."CsamReportListedImage" (public.csam_report_listed_id_key("imageId"));

INSERT INTO public."CsamReportListedImage" ("reportId", "imageId")
SELECT DISTINCT r."id", x FROM public."CsamReport" r, public.csam_report_image_listings(r."images") x;

-- Rewrites a report's rows from its "images". UPDATE clears both the old and new id: this trigger fires before the
-- foreign key's ON UPDATE CASCADE.
CREATE FUNCTION public.csam_report_sync_listed_images() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public."CsamReportListedImage" WHERE "reportId" = OLD."id";
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    DELETE FROM public."CsamReportListedImage" WHERE "reportId" IN (OLD."id", NEW."id");
  END IF;
  INSERT INTO public."CsamReportListedImage" ("reportId", "imageId")
  SELECT NEW."id", x FROM public.csam_report_image_listings(NEW."images") x
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.csam_report_sync_listed_images() FROM PUBLIC;

CREATE TRIGGER "CsamReport_sync_listed_images"
AFTER INSERT OR DELETE ON public."CsamReport"
FOR EACH ROW EXECUTE FUNCTION public.csam_report_sync_listed_images();

CREATE TRIGGER "CsamReport_sync_listed_images_update"
AFTER UPDATE ON public."CsamReport"
FOR EACH ROW WHEN (OLD."images" IS DISTINCT FROM NEW."images" OR OLD."id" IS DISTINCT FROM NEW."id")
EXECUTE FUNCTION public.csam_report_sync_listed_images();

-- Created after the backfill, which runs at depth 0. A write from inside a trigger (the sync above, the foreign key's
-- cascade) runs at depth 2 or more and passes.
CREATE FUNCTION public.csam_report_listed_image_refuse_direct() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' OR pg_trigger_depth() <= 1 THEN
    RAISE EXCEPTION '"CsamReportListedImage" is written only by the triggers on "CsamReport"';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CsamReportListedImage_refuse_direct"
BEFORE INSERT OR UPDATE OR DELETE ON public."CsamReportListedImage"
FOR EACH ROW EXECUTE FUNCTION public.csam_report_listed_image_refuse_direct();

CREATE TRIGGER "CsamReportListedImage_refuse_truncate"
BEFORE TRUNCATE ON public."CsamReportListedImage"
FOR EACH STATEMENT EXECUTE FUNCTION public.csam_report_listed_image_refuse_direct();

ALTER TABLE public."CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images";
ALTER TABLE public."CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_sync_listed_images_update";
ALTER TABLE public."CsamReportListedImage" ENABLE ALWAYS TRIGGER "CsamReportListedImage_refuse_direct";
ALTER TABLE public."CsamReportListedImage" ENABLE ALWAYS TRIGGER "CsamReportListedImage_refuse_truncate";

-- begin: existing CsamReport triggers
-- The append-only guards from 20261112120000_csam_report_append_only, also skipped by a replica-mode session until now.
ALTER TABLE public."CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_guard_sent";
ALTER TABLE public."CsamReport" ENABLE ALWAYS TRIGGER "CsamReport_refuse_truncate";
-- end: existing CsamReport triggers

-- The listing check for a role that may not read "CsamReport" (the Knights app's readiness): counts and trigger
-- names only, never a report or image id. The body is CSAM_REPORT_LISTING_CHECK_SQL (csam-report-listing.ts),
-- between the generated markers; csam-report-listing.pglite.test.ts fails if they differ.
CREATE FUNCTION public.csam_report_listing_check()
RETURNS TABLE ("missingTriggers" TEXT[], "missingRows" INT, "extraRows" INT)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
SELECT c."missingTriggers", cardinality(c."missingRows"), cardinality(c."extraRows") FROM (
-- begin: generated CSAM_REPORT_LISTING_CHECK_SQL
SELECT
  ARRAY(
    SELECT want.name FROM (VALUES ('CsamReport', 'CsamReport_sync_listed_images'), ('CsamReport', 'CsamReport_sync_listed_images_update'), ('CsamReportListedImage', 'CsamReportListedImage_refuse_direct'), ('CsamReportListedImage', 'CsamReportListedImage_refuse_truncate')) want(tbl, name)
    WHERE NOT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgname = want.name AND t.tgrelid = format('public.%I', want.tbl)::regclass AND t.tgenabled = 'A'
    )
    ORDER BY want.name
  ) AS "missingTriggers",
  ARRAY(
    SELECT DISTINCT m."reportId" FROM (SELECT r.id AS "reportId", x AS "imageId",
      CASE WHEN x ~ '^(0|-?[1-9][0-9]{0,17})$' THEN x::bigint END AS "imageIdNum"
    FROM "CsamReport" r, csam_report_image_listings(r.images) x EXCEPT SELECT "reportId", "imageId", "imageIdNum" FROM "CsamReportListedImage") m ORDER BY 1
  ) AS "missingRows",
  ARRAY(
    SELECT DISTINCT e."reportId" FROM (SELECT "reportId", "imageId", "imageIdNum" FROM "CsamReportListedImage" EXCEPT SELECT r.id AS "reportId", x AS "imageId",
      CASE WHEN x ~ '^(0|-?[1-9][0-9]{0,17})$' THEN x::bigint END AS "imageIdNum"
    FROM "CsamReport" r, csam_report_image_listings(r.images) x) e ORDER BY 1
  ) AS "extraRows"
-- end: generated CSAM_REPORT_LISTING_CHECK_SQL
) c
$$;
REVOKE ALL ON FUNCTION public.csam_report_listing_check() FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'knights_app') THEN
    GRANT EXECUTE ON FUNCTION public.csam_report_listing_check() TO knights_app;
  END IF;
END;
$$;

-- Readable by exactly the roles that may read "CsamReport" now, and written by no one. REVOKE ... FROM PUBLIC does not
-- undo a grant that default privileges gave a named role, so every grant but the owner's goes first.
REVOKE ALL ON public."CsamReportListedImage" FROM PUBLIC;
DO $$
DECLARE
  grantee TEXT;
BEGIN
  FOR grantee IN
    SELECT DISTINCT pg_get_userbyid(a.grantee)
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'public."CsamReportListedImage"'::regclass
      AND a.grantee <> 0
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON public."CsamReportListedImage" FROM %I', grantee);
  END LOOP;
END;
$$;
DO $$
DECLARE
  reader TEXT;
BEGIN
  FOR reader IN
    SELECT DISTINCT pg_get_userbyid(a.grantee)
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.oid = 'public."CsamReport"'::regclass
      AND a.privilege_type = 'SELECT'
      AND a.grantee <> 0
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT ON public."CsamReportListedImage" TO %I', reader);
  END LOOP;
END;
$$;

COMMIT;
