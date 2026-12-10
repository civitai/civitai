-- Step 1 of 6. Apply before the deploy that reads "sourceKey", then 20280115120050 (its index).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "sourceKey" TEXT;
COMMIT;

-- Negative entityIds for "UploadSourceDelete" rows that track an orphan copy (no Image row).
CREATE SEQUENCE IF NOT EXISTS upload_source_orphan_seq;

-- Upload keys the sweep holds back past the per-uploader cap; the CDN sync denies each one listed.
CREATE TABLE IF NOT EXISTS "UploadSourceHeld" (
  key          text PRIMARY KEY,
  "uploaderId" integer NOT NULL,
  "heldAt"     timestamp(3) NOT NULL DEFAULT now()
);

-- One row per Blocked image copied or ingested from a client upload key (trigger
-- upload_source_block_hold). The CDN sync denies a key while any row names it, so the deny outlives a
-- deleted copy; the row's unblock removes its own row. No FK: the row stays when the image is deleted.
CREATE TABLE IF NOT EXISTS "UploadSourceBlockHold" (
  key       text NOT NULL,
  "imageId" integer NOT NULL,
  "heldAt"  timestamp(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (key, "imageId")
);
