-- For purge-replaced-files' scan of deleted files. CONCURRENTLY: run it on its own, outside a
-- transaction. IF NOT EXISTS skips an INVALID index left by an interrupted build: check
-- pg_index.indisvalid afterwards, and if false drop it CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModelFile_deletedAt_idx"
  ON "ModelFile" ("deletedAt")
  WHERE "deletedAt" IS NOT NULL;
