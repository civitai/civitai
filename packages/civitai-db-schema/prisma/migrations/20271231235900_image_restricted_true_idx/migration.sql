-- The Knights restricted-review backlog reads restricted image ids newest first from this index, a page at a
-- time (`backlogCandidates` in src/server/services/knights/restricted-review.ts). It was first created outside
-- the migrations, hence IF NOT EXISTS.
-- CONCURRENTLY, so run it on its own, outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_image_restricted_true
  ON "Image" (id) WHERE "modelRestricted" = true;
