-- The purge-replaced-files job's scan of deleted files. Only deleted rows are indexed, so it stays
-- small. Apply before the deploy. CONCURRENTLY, so run it on its own, outside a transaction.
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build: check pg_index.indisvalid
-- afterwards, and if false drop it CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModelFile_deletedAt_idx"
  ON "ModelFile" ("deletedAt")
  WHERE "deletedAt" IS NOT NULL;
