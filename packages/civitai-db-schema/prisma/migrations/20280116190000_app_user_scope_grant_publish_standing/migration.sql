-- App Blocks: a viewer's per-app opt-in to publish that app's own outputs to its shared grid
-- without the host's per-publish confirm. The value is the app version key the viewer opted in
-- on (approved version sha, or version string, plus the approved scope set); a new approved
-- version no longer matches, so the opt-in lapses and the confirm returns. NULL = not opted in.
--
-- Apply by hand; this repo does not run prisma migrate deploy. Apply BEFORE the code that
-- reads it ships. Code that lands first still never skips a confirm: `readPublishStanding`
-- reads a missing column as not opted in and the clear-writes skip it.
--
-- Nullable with no default: metadata-only, no table rewrite, safe while the site is up. No
-- backfill: nobody has opted in.

ALTER TABLE "app_user_scope_grants"
  ADD COLUMN IF NOT EXISTS "publish_standing_version" TEXT;
