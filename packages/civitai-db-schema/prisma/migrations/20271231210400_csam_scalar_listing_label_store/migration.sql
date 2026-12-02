-- A CsamReport may list an image as {"id": n} or as a bare n or "n". label_store.image_row_excluded also reads the
-- bare form, through the SQL of `CSAM_REPORT_LISTED_IMAGE_IDS_SQL` (packages/civitai-shared/src/held-media.ts) with
-- the table schema-qualified, which `appeal-decision-records.behavior.test.ts` pins this copy to. Its TypeScript
-- twins are `excludedImageRow` and `sweepLabelStore` in src/server/jobs/appeal-decision-records.ts.
--
-- Apply MANUALLY, per environment, as the owner of the label_store schema, after
-- 20271210120100_csam_comma_list_label_store. Re-runnable. CREATE OR REPLACE keeps the function's owner and grants.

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
SELECT listed.id FROM (
    SELECT CASE jsonb_typeof(le) WHEN 'object' THEN le ->> 'id' ELSE le #>> '{}' END AS id
    FROM public."CsamReport" lr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(lr.images) = 'array' THEN lr.images ELSE '[]'::jsonb END
    ) le
  ) listed
  WHERE listed.id IS NOT NULL
  )
$$;
