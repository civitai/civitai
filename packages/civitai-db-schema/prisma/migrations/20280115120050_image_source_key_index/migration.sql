-- Step 2 of 5. Apply right after 20280115120000 and BEFORE the deploy: the deployed CDN sync and
-- generation-input reads filter on "sourceKey" whatever the flags say.
-- Run outside a transaction (CONCURRENTLY), then check pg_index.indisvalid; if false, DROP INDEX
-- CONCURRENTLY "Image_sourceKey_idx" and run this again (IF NOT EXISTS skips an invalid index).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Image_sourceKey_idx"
  ON "Image" ("sourceKey") WHERE "sourceKey" IS NOT NULL;
