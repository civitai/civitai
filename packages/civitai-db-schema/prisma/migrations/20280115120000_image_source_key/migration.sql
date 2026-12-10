-- Step 1 of 4. Apply before the deploy that reads "sourceKey", then 20280115120050 (its index).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS "sourceKey" TEXT;
COMMIT;

-- Negative entityIds for "UploadSourceDelete" rows that track an orphan copy (no Image row).
CREATE SEQUENCE IF NOT EXISTS upload_source_orphan_seq;

-- Client upload keys the CDN sync denies while listed: 'capped' (changed after the copy, waiting
-- past the uploader's daily cap for the sweep to ingest it) or 'blocked' (a row copied from or
-- ingested from the key was blocked; kept so the deny outlives that row).
CREATE TABLE IF NOT EXISTS "UploadSourceHeld" (
  key          text PRIMARY KEY,
  "uploaderId" integer NOT NULL,
  reason       text NOT NULL DEFAULT 'capped',
  "heldAt"     timestamp(3) NOT NULL DEFAULT now()
);
