-- Reads that count one kind of moderator activity over a recent window:
--   ... WHERE activity = $1 AND "createdAt" > now() - interval '...'
-- The only time index on "ModActivity" is ("createdAt") alone, which walks every activity in the
-- window. This one answers the count from the index.
--
-- Hand-applied, outside a transaction (CONCURRENTLY). A build that fails leaves an INVALID index:
-- drop it and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModActivity_activity_createdAt_idx"
  ON "ModActivity" (activity, "createdAt");
