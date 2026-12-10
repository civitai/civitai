-- Step 4 of 4. Apply after 20280115120100_upload_source_delete_type (the function names its value).
--
-- A row copied from a client upload key ("sourceKey") or ingested from one by the upload-source
-- sweep (metadata.rewrittenFrom) that becomes Blocked:
--   - lists the key in "UploadSourceHeld" (reason 'blocked'), which the CDN sync denies for as long
--     as it is listed, so the deny outlives the row when another store still reads the key and the
--     sweep leaves it in place;
--   - queues a CDN sync for the key (a copied row's own sync, queued by the cdn-access trigger on
--     the same transition, already carries its source key; an ingested row's does not);
--   - makes a copied row's sweep row due at once, rather than a day after the copy.
--
-- Write cost: WHEN-filtered at the row level, so only a transition into Blocked of a row with one of
-- those keys calls the function: one upsert, one queue upsert, one "JobQueue" update by primary key.

CREATE OR REPLACE FUNCTION upload_source_blocked_due()
RETURNS TRIGGER AS $$
DECLARE
  k text := COALESCE(NEW."sourceKey", NEW.metadata->>'rewrittenFrom');
BEGIN
  INSERT INTO "UploadSourceHeld" (key, "uploaderId", reason)
  VALUES (k, NEW."userId", 'blocked')
  ON CONFLICT (key) DO UPDATE SET reason = 'blocked';

  PERFORM queue_cdn_access_sync(NEW.id, 'Image', jsonb_build_object('sourceKey', k));

  IF NEW."sourceKey" IS NOT NULL THEN
    UPDATE "JobQueue"
    SET "createdAt" = clock_timestamp() - interval '24 hours'
    WHERE "entityType" = 'Image' AND "entityId" = NEW.id AND type = 'UploadSourceDelete';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS trg_upload_source_blocked_due ON "Image";
CREATE TRIGGER trg_upload_source_blocked_due
  AFTER UPDATE OF ingestion ON "Image"
  FOR EACH ROW
  WHEN (
    (NEW."sourceKey" IS NOT NULL OR NEW.metadata ? 'rewrittenFrom')
    AND NEW.ingestion = 'Blocked'
    AND OLD.ingestion IS DISTINCT FROM 'Blocked'
  )
  EXECUTE FUNCTION upload_source_blocked_due();

COMMIT;
