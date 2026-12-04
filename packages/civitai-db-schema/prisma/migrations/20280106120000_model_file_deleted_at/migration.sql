-- When the owner deleted this Training Data file; NULL means it is live. A deleted file is hidden
-- from everyone but moderators until the purge-replaced-files job removes it. Apply before the
-- deploy, then the index migration.
SET lock_timeout = '5s';
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "deletedAt" timestamptz;
