-- The two label_store functions that read CsamReport listings read "CsamReportListedImage" (kept by the triggers
-- 20280108130000_csam_report_listed_image adds) instead of expanding "CsamReport".images. Same answers: a cost change
-- only. Each is CREATE OR REPLACE with the same signature, so owners, grants and callers are kept:
-- - v3_owner_media_held: its listing is CSAM_REPORT_LISTED_IMAGE_IDS_SQL (held-media.ts), and it keeps the jit = off
--   20280108120200 gave it, which CREATE OR REPLACE would otherwise reset;
--   label-store.v3.behavior.test.ts pins it.
-- - image_row_excluded: the same SQL with the table schema-qualified, since its search_path is label_store;
--   appeal-decision-records.behavior.test.ts pins it.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after 20280108130200. Re-runnable.

-- One transaction with lock_timeout: on "canceling statement due to lock timeout" it rolls back whole; run it again.
-- It refuses, changing nothing, while a migration it needs is missing.
BEGIN;
SET LOCAL lock_timeout = '3s';
DO $$
BEGIN
  IF coalesce(position('CsamReportListedImage' IN pg_get_viewdef(to_regclass('label_store.v3_image_held'))), 0) = 0 THEN
    RAISE EXCEPTION 'apply 20280108130200_label_store_listed_image_table first';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION label_store.v3_owner_media_held(p_user_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
SET jit = off
AS $$
  SELECT p_user_id IS NULL
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = p_user_id AND ti."needsReview" = 'csam')
    OR EXISTS (SELECT 1 FROM "Image" ti WHERE ti."userId" = p_user_id AND ti."blockedFor" = 'CSAM')
    OR p_user_id IN (
      SELECT ri."userId" FROM (SELECT li."imageId" AS id FROM "CsamReportListedImage" li) l
      JOIN "Image" ri ON ri.id = CASE WHEN l.id ~ '^[0-9]{1,9}$' THEN l.id::int END
    )
$$;

CREATE OR REPLACE FUNCTION label_store.image_row_excluded(p_image_id INTEGER)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = label_store, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public."Image" i
    WHERE i."id" = p_image_id AND (
      i."needsReview" = 'csam'
      OR EXISTS (
        SELECT 1 FROM unnest(string_to_array(i."blockedFor", ',')) AS mw_reason(value)
        WHERE lower(btrim(mw_reason.value)) = 'csam'
      )
      OR i."userId" IN (SELECT c."userId" FROM public."CsamReport" c WHERE c."userId" IS NOT NULL)
    )
  ) OR (p_image_id)::text IN (
SELECT li."imageId" AS id FROM public."CsamReportListedImage" li
  )
$$;
COMMIT;
