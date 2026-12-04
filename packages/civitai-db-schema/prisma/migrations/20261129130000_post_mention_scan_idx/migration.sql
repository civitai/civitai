-- Post @mention notifications (new-mention, src/server/notifications/mention.notifications.ts) look
-- for published posts with a mention in their description, touched since the processor's last run.
-- Without this index every run is a seq scan of "Post".
--
-- HAND-APPLIED, BEFORE the deploy that ships `postMentionsSql`. Additive; notifications are correct
-- without it, only slow. The expression and the predicate must match `postMentionsSql` exactly, or
-- the planner will not use it.
-- RUN OUTSIDE ANY TRANSACTION (CONCURRENTLY). A failed build leaves an INVALID index:
-- DROP INDEX IF EXISTS "Post_mention_scan_idx", then re-run.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_mention_scan_idx"
  ON "Post" (GREATEST("publishedAt", "updatedAt"))
  WHERE "publishedAt" IS NOT NULL AND detail LIKE '%"mention:%';
