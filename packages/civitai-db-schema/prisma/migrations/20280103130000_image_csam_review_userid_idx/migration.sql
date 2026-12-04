-- The model listings' owner-level CSAM-review check asks whether the owner has any image with
-- "needsReview" = 'csam'. Mirrors "Image_csam_blocked_userId_idx" (blockedFor = 'CSAM'), so the check
-- is an index probe instead of a walk over the owner's images.
-- CONCURRENTLY: run outside a transaction.
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after applying, check
-- pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run this again.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Image_csam_review_userId_idx" ON "Image" ("userId") WHERE "needsReview" = 'csam';
