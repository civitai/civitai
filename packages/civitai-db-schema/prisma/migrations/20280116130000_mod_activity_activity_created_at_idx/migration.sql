-- Reads that count one kind of moderator activity over a recent window:
--   ... WHERE activity = $1 AND "createdAt" > now() - interval '...'
-- The existing ("createdAt") index walks every activity in the window; this one answers the count
-- from the index.
--
-- Hand-applied, outside a transaction (CONCURRENTLY). A build that fails leaves an INVALID index:
-- drop it and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "ModActivity_activity_createdAt_idx"
  ON "ModActivity" (activity, "createdAt");
