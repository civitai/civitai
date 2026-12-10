-- Step 4 of 4. Apply after 20280115120100_upload_source_delete_type (the function names its value).
--
-- For a row copied from a client upload key ("sourceKey") or ingested from one by the upload-source
-- sweep (metadata.rewrittenFrom):
--   - into Blocked, or inserted Blocked (a banned owner's save): lists (key, row) in "UploadSourceBlockHold", which the CDN sync denies while any
--     row names the key, so the deny outlives the row when another store still reads the key; queues
--     the key's CDN sync; makes a copied row's sweep row due at once rather than a day after the copy.
--   - out of Blocked: removes that row's own hold and queues the key's CDN sync, so an unblock lifts
--     the deny unless another Blocked row still holds the key. Holds of the sweep's cap
--     ("UploadSourceHeld") are not touched.
-- A copied row's own CDN sync (queued by the cdn-access trigger) already carries its source key; an
-- ingested row's does not, hence the explicit queue.

CREATE OR REPLACE FUNCTION upload_source_block_hold()
RETURNS TRIGGER AS $$
DECLARE
  k text := COALESCE(NEW."sourceKey", NEW.metadata->>'rewrittenFrom');
BEGIN
  INSERT INTO "UploadSourceBlockHold" (key, "imageId") VALUES (k, NEW.id)
  ON CONFLICT (key, "imageId") DO NOTHING;

  PERFORM queue_cdn_access_sync(NEW.id, 'Image', jsonb_build_object('sourceKey', k));

  IF NEW."sourceKey" IS NOT NULL THEN
    UPDATE "JobQueue"
    SET "createdAt" = clock_timestamp() - interval '24 hours'
    WHERE "entityType" = 'Image' AND "entityId" = NEW.id AND type = 'UploadSourceDelete';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION upload_source_block_release()
RETURNS TRIGGER AS $$
DECLARE
  k text := COALESCE(NEW."sourceKey", NEW.metadata->>'rewrittenFrom');
BEGIN
  DELETE FROM "UploadSourceBlockHold" WHERE key = k AND "imageId" = NEW.id;
  PERFORM queue_cdn_access_sync(NEW.id, 'Image', jsonb_build_object('sourceKey', k));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS trg_upload_source_block_hold ON "Image";
CREATE TRIGGER trg_upload_source_block_hold
  AFTER UPDATE OF ingestion ON "Image"
  FOR EACH ROW
  WHEN (
    NEW.ingestion = 'Blocked'
    AND OLD.ingestion IS DISTINCT FROM 'Blocked'
    AND (NEW."sourceKey" IS NOT NULL OR NEW.metadata ? 'rewrittenFrom')
  )
  EXECUTE FUNCTION upload_source_block_hold();

DROP TRIGGER IF EXISTS trg_upload_source_block_hold_insert ON "Image";
CREATE TRIGGER trg_upload_source_block_hold_insert
  AFTER INSERT ON "Image"
  FOR EACH ROW
  WHEN (
    NEW.ingestion = 'Blocked'
    AND (NEW."sourceKey" IS NOT NULL OR NEW.metadata ? 'rewrittenFrom')
  )
  EXECUTE FUNCTION upload_source_block_hold();

DROP TRIGGER IF EXISTS trg_upload_source_block_release ON "Image";
CREATE TRIGGER trg_upload_source_block_release
  AFTER UPDATE OF ingestion ON "Image"
  FOR EACH ROW
  WHEN (
    OLD.ingestion = 'Blocked'
    AND NEW.ingestion IS DISTINCT FROM 'Blocked'
    AND (NEW."sourceKey" IS NOT NULL OR NEW.metadata ? 'rewrittenFrom')
  )
  EXECUTE FUNCTION upload_source_block_release();

COMMIT;
