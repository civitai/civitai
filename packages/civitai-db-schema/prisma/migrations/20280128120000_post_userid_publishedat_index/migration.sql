-- The owner's own Images/Videos tab (getAllImagesUncaptured in
-- src/server/services/image.service.ts) orders by when each post went live,
-- `p."publishedAt"`, and filters `p."userId" = <owner>`. With no `Post` index
-- leading on "userId", the planner must collect every image the owner has and
-- sort them all before LIMIT. This index lets it walk the owner's posts in
-- publish order and stop at the page.
--
-- CONCURRENTLY, so not inside a transaction and not dry-runnable in
-- BEGIN … ROLLBACK: a plain CREATE INDEX would block writes to "Post" for the build.
-- A failed build leaves an INVALID index; check and drop it before retrying:
--   SELECT indexrelid::regclass, indisvalid FROM pg_index
--    WHERE indexrelid = '"Post_userId_publishedAt_idx"'::regclass;
--   DROP INDEX CONCURRENTLY IF EXISTS "Post_userId_publishedAt_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_userId_publishedAt_idx"
  ON "Post" ("userId", "publishedAt");
