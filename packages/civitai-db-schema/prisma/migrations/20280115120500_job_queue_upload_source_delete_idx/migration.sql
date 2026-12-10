-- Step 6 of 6. Apply after 20280115120100_upload_source_delete_type (the predicate names its
-- value) and before any slice flag is on: the upload-source sweep pages these rows oldest first.
-- Run outside a transaction (CONCURRENTLY), then check pg_index.indisvalid; if false, DROP INDEX
-- CONCURRENTLY "JobQueue_uploadSourceDelete_idx" and run this again (IF NOT EXISTS skips an invalid
-- index).
CREATE INDEX CONCURRENTLY IF NOT EXISTS "JobQueue_uploadSourceDelete_idx"
  ON "JobQueue" ("createdAt", "entityId") WHERE type = 'UploadSourceDelete';
