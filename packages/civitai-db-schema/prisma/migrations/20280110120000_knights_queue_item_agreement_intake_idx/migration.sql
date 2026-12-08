-- The Knights agreement intake's candidate read, one level at a time, newest first:
--   ... WHERE "questionKey" = $1 AND "minRank" = 'Knight' AND "resolvedValue" = $2
--     AND "status" = 'Resolved' AND "appliedAt" IS NOT NULL AND "resolvedAt" >= $3
--   ORDER BY "resolvedAt" DESC LIMIT $4
-- Without it the read settles every verdict of the last 14 days before sorting, past the Knights role's 30 s timeout.
--
-- MANUAL APPLY, per environment. CONCURRENTLY cannot run inside a transaction, so run this ONE statement on its own.
-- It does not block writes to "KnightsQueueItem".
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after applying, check pg_index.indisvalid,
-- and if false run `DROP INDEX CONCURRENTLY IF EXISTS "KnightsQueueItem_agreement_intake_idx"` and re-run.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "KnightsQueueItem_agreement_intake_idx"
  ON "KnightsQueueItem" ("questionKey", "minRank", "resolvedValue", "resolvedAt" DESC)
  WHERE "status" = 'Resolved' AND "appliedAt" IS NOT NULL;
