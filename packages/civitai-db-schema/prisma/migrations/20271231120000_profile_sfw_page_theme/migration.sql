-- civitai.com's own profile page colours. Apply before the code that reads the column deploys.
SET lock_timeout = '5s';

ALTER TABLE "UserProfile" ADD COLUMN IF NOT EXISTS "sfwPageTheme" JSONB;
