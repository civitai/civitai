-- image_delivery_lookup(url): a song reports its metadata shown. Same change as
-- `imageDeliveryStatement` in src/server/services/image-delivery.service.ts; the two are pinned to
-- the same rows by src/server/services/__tests__/image-delivery-lookup-fn.parity.pg.test.ts.
--
-- Why: the image-cacher refuses an audio file whose metadata is hidden (it cannot strip metadata
-- from audio yet), so a song whose owner hid the prompt does not play or download. Until the cacher
-- can strip it, a song tells the delivery path its metadata is shown; the app and API still hide
-- the prompt, and the MP3 keeps it.
--
-- Apply this MANUALLY, per environment, exactly as 20261106120000_image_delivery_lookup_fn: as the
-- owner of "Image" (SET ROLE <owner>; from a superuser session), never as a superuser. CREATE OR
-- REPLACE keeps the function's owner and its existing EXECUTE grants; the REVOKE is idempotent.

BEGIN;

DO $$
BEGIN
    IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user) THEN
        RAISE EXCEPTION 'apply as the owner of "Image" (SET ROLE <owner>), not a superuser';
    END IF;
END
$$;

CREATE OR REPLACE FUNCTION public.image_delivery_lookup(p_url text)
RETURNS TABLE (
    id integer,
    url text,
    "hideMeta" boolean,
    type public."MediaType",
    "mimeType" text
)
LANGUAGE sql
STABLE
STRICT
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT i.id, i.url, (i."hideMeta" AND i.type <> 'audio'::public."MediaType"), i.type, i."mimeType"
    FROM public."Image" i
    WHERE i.url = p_url
      AND NOT (
          i.ingestion = 'NotFound'::public."ImageIngestionStatus"
          AND NOT (i."hideMeta" AND i.type <> 'audio'::public."MediaType")
      )
    -- By the reported "hideMeta" (column 3): a bare name would read the OUT parameter of that name.
    ORDER BY 3 DESC
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION public.image_delivery_lookup(text) FROM PUBLIC;

COMMIT;
