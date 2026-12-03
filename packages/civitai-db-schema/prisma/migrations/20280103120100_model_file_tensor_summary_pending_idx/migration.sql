-- The fill-model-file-tensor-summary job's queue: scanned weight files it has not read yet, newest
-- first. It shrinks to almost nothing once the backlog is filled. Apply before the deploy, or every
-- run of the job scans "ModelFile".
-- CONCURRENTLY, so run it on its own, outside a transaction. IF NOT EXISTS also skips an INVALID index
-- left by an interrupted build: check pg_index.indisvalid afterwards, and if false drop it
-- CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModelFile_tensorSummary_pending_idx"
  ON "ModelFile" ("id")
  WHERE "tensorSummary" IS NULL AND "scannedAt" IS NOT NULL
    AND "type" IN ('Model', 'Pruned Model', 'UNet', 'Diffusion Model');
