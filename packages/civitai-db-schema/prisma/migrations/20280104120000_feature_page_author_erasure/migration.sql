-- Feature Pages: authors the data platform has erased, and the text version a clean scan cleared.
-- New table, empty; one nullable column, no default, no backfill in SQL (the sweep fills it). The code
-- tolerates the column missing, but the moderator unhide reads it: apply BEFORE deploying the code.
-- Expects 20271129120000_feature_page_mirror_lift to be applied already.
BEGIN;
SET LOCAL lock_timeout = '3s';
CREATE TABLE IF NOT EXISTS "FeaturePageAuthorErasure" (
  "userId"      INTEGER PRIMARY KEY,
  "erasedAt"    TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  "signedAt"    TIMESTAMPTZ(6) NOT NULL,
  "kid"         TEXT NOT NULL,
  "priorStates" JSONB NOT NULL DEFAULT '{}'
);
ALTER TABLE "FeaturePageCommentMirror" ADD COLUMN IF NOT EXISTS "scanClearVersion" INTEGER;
COMMIT;
