-- The fill-model-file-tensor-summary job's retry queue: files with a retry marker, being read or
-- whose read the host failed. A file leaves it once read, so it stays small. Apply before the deploy.
-- CONCURRENTLY, so run it on its own, outside a transaction. IF NOT EXISTS also skips an INVALID index
-- left by an interrupted build: check pg_index.indisvalid afterwards, and if false drop it
-- CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModelFile_tensorSummary_retry_idx"
  ON "ModelFile" ("id")
  WHERE "tensorSummary" ->> 'retryable' = 'true';
