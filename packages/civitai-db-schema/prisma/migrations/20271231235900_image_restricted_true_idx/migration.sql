-- The Knights restricted-review backlog reads restricted image ids newest first from this index, a page at a
-- time (`backlogCandidates` in src/server/services/knights/restricted-review.ts). Production already has it,
-- created outside the migrations, so IF NOT EXISTS makes this a no-op there; it brings other databases in line.
-- CONCURRENTLY, so run it on its own, outside a transaction.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_image_restricted_true
  ON "Image" (id) WHERE "modelRestricted" = true;
