-- Planner statistics for CollectionItem.status: sample 10x more rows (1000 vs the default 100).
-- REVIEW is a tiny fraction of CollectionItem, so the default sample can miss it entirely. The
-- planner then estimates almost no REVIEW rows and drives getPendingCollectionReviewCounts
-- (user.checkNotifications) from the status index, checking every REVIEW item site-wide on each
-- call instead of the viewer's own collections. A larger sample keeps REVIEW in the statistics.
-- Statistics only: no schema change, takes SHARE UPDATE EXCLUSIVE (does not block reads or writes).
-- MANUAL APPLY, per writable environment. Run ANALYZE "CollectionItem" after applying.
ALTER TABLE "CollectionItem" ALTER COLUMN "status" SET STATISTICS 1000;
