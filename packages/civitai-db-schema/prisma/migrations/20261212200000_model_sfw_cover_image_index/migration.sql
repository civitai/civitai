-- "Model"."sfwCoverImageId" has no index. The image jobs now look models up by it every run
-- (`findModelsWithLostComCover`, called from the update-nsfw-levels and job-queue-cleanup jobs,
-- each once a minute), and with nothing to serve `"sfwCoverImageId" = ANY($1)` each lookup is a
-- parallel sequential scan of the whole table: measured on the replica 2026-12-12 at 142 ms and
-- ~115,000 shared buffers per call, about 975,000 rows. Only about 2,000 models carry a .com cover,
-- so the index is partial and tiny. The code is correct without it, only slower; apply in either
-- order.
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
