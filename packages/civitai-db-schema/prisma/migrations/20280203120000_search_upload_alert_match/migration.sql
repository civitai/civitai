-- SearchUploadAlert: which blocked entry a refused search upload matched. Null on every other row.
-- NOT AUTO-APPLIED: run by hand, dev first, then production.
--
-- ORDER: apply BEFORE deploying the writing code. Without the columns the upload is still refused,
-- but its row cannot be written and is only logged as failed.
--
-- Additive and idempotent: nullable columns with no default, so no table rewrite and no backfill.
-- ROLLBACK: drop the three columns.

SET lock_timeout = '3s';

ALTER TABLE "SearchUploadAlert"
  ADD COLUMN IF NOT EXISTS "matchedHash" TEXT,
  ADD COLUMN IF NOT EXISTS "matchedReason" TEXT,
  ADD COLUMN IF NOT EXISTS "matchedImageId" TEXT;
