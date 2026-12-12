-- "Model"."sfwCoverImageId" had no index, so `findModelsWithLostComCover`'s
-- `"sfwCoverImageId" = ANY($1)` was a sequential scan of the whole Model table. Few models carry a
-- .com cover, so the index is partial and small. The code is correct without it, only slower;
-- apply in either order.
--
-- Partial, so it lives only here: Prisma's schema cannot express it (as with the Comment v3
-- indexes), and the drift check does not cover indexes.
--
-- CONCURRENTLY, so building it cannot lock out model writes. For whoever applies this by hand:
--
--   1. It must NOT be wrapped in a transaction block -- run this statement on its own.
--   2. `SET lock_timeout = 0` for this session: a timeout at either end of the build fails
--      dirty and leaves an INVALID index behind.
--   3. IF NOT EXISTS matches on the NAME. If a previous attempt left an invalid index, this
--      reports success and creates nothing; drop it first:
--        DROP INDEX CONCURRENTLY "Model_sfwCoverImageId_idx";
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Model_sfwCoverImageId_idx"
  ON "Model" ("sfwCoverImageId")
  WHERE "sfwCoverImageId" IS NOT NULL;

-- VERIFY against the primary, by the flag rather than the exit code:
--   SELECT indisvalid FROM pg_index WHERE indexrelid = '"Model_sfwCoverImageId_idx"'::regclass;
-- If that returns false: REINDEX INDEX CONCURRENTLY "Model_sfwCoverImageId_idx";
