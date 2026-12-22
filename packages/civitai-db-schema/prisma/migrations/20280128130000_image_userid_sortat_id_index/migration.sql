-- The owner's own media tab (getAllImages with `ownerSeesHeld`, Newest/Oldest) filters on
-- "userId" and orders by ("sortAt", id), paging with a row comparison on the same pair. Without
-- this index every page reads and sorts all of the owner's images: 27 s for a ~900k-image gallery
-- on the dev database.
--
-- APPLY BEFORE THE CODE DEPLOYS. Unlike a planner-only index, the read that needs it ships in the
-- same PR, and without it that read is the 27 s plan above. Apply it to every database the main
-- app reads (dev for previews, then prod), check it is valid, then deploy.
--
-- CONCURRENTLY, so it cannot run inside a transaction: send it on its own, not in BEGIN/ROLLBACK.
-- On a table this size the build takes a long time and holds no lock that blocks writes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Image_userId_sortAt_id_idx"
  ON "Image" ("userId", "sortAt", "id");

-- VERIFY. An interrupted CONCURRENTLY build leaves the index marked invalid: the planner ignores
-- it while every write still maintains it, and IF NOT EXISTS turns a retry into a silent no-op.
--
--   SELECT indisvalid FROM pg_index WHERE indexrelid = '"Image_userId_sortAt_id_idx"'::regclass;
--
-- If that returns false: DROP INDEX CONCURRENTLY "Image_userId_sortAt_id_idx"; then re-run the
-- statement above.
