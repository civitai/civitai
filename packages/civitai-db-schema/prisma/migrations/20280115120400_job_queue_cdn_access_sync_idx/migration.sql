-- Step 5 of 5. Apply before any slice flag is on: the copy check and the upload-source sweep look
-- up queued CdnAccessSync rows by their payload, and this keeps that read to those rows alone.
-- Run outside a transaction (CONCURRENTLY), then check pg_index.indisvalid; if false, DROP INDEX
-- CONCURRENTLY "JobQueue_cdnAccessSync_idx" and run this again (IF NOT EXISTS skips an invalid index).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "JobQueue_cdnAccessSync_idx"
  ON "JobQueue" ("entityType", "entityId") WHERE type = 'CdnAccessSync';
