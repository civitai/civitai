-- Set when the owner deletes a Training Data file; NULL means live.
-- Apply before the deploy, then the index migration.
SET lock_timeout = '5s';
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "deletedAt" timestamptz;
