-- The image ids a CsamReport lists, indexed, so a statement over one image (label_store.v3_image_held) probes the
-- reports for that id (csamReportListsImageSql, packages/civitai-shared/src/held-media.ts) instead of expanding every
-- report's listing. An entry is read as LISTED_IMAGE_IDS_SQL reads it: an {"id": ...} object or a bare value, a
-- number or a string of at most 18 digits; anything else lists nothing. Never raises, since every CsamReport write
-- evaluates it: the cast runs only behind the digit pattern.
--
-- Apply MANUALLY, per environment, before 20280108120200_label_store_v3_held_probe. Re-runnable. The index is
-- CONCURRENTLY: run it with psql -f, never -1, after the function. IF NOT EXISTS also skips an INVALID index left by an
-- interrupted build; after applying, check pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run it again.
-- EXECUTE stays with PUBLIC: every role that writes "CsamReport" evaluates the index expression.
-- The index stores the function's output: a later change to its body must be followed by
-- REINDEX INDEX CONCURRENTLY "CsamReport_listed_ids_idx", or probes read the old listings
-- (label-store.v3-held-probe.behavior.test.ts pins the body).
CREATE OR REPLACE FUNCTION public.csam_report_listed_ids(p_images JSONB)
RETURNS BIGINT[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
COST 1000
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(array_agg(DISTINCT x.id ORDER BY x.id) FILTER (WHERE x.id IS NOT NULL), '{}')
  FROM (
    SELECT CASE WHEN e.t ~ '^[0-9]{1,18}$' THEN (e.t)::bigint END AS id
    FROM (
      SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS t
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p_images) = 'array' THEN p_images ELSE '[]'::jsonb END
      ) le
    ) e
  ) x
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS "CsamReport_listed_ids_idx"
  ON "CsamReport" USING gin (public.csam_report_listed_ids("images"));
