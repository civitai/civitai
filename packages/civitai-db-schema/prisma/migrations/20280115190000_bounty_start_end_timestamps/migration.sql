-- Bounty.startsAt / expiresAt become exact instants (timestamp(3), UTC) instead of calendar days
-- (date), so a creator can pick a time and every viewer sees it in their own zone.
--
-- Every existing row keeps its current end: a date casts to 00:00:00 UTC of that day, which is
-- the instant the close job already compared against, so no bounty opens or closes at a different
-- time because of this migration.
--
-- MANUAL APPLY, per environment, BEFORE the code that writes full timestamps deploys: until the
-- columns are timestamps, a bounty saved with a time-of-day stores only its day. Rewrites the
-- table (two column type changes in one statement); run it in a quiet window.
ALTER TABLE public."Bounty"
  ALTER COLUMN "startsAt" TYPE timestamp(3) USING "startsAt"::timestamp,
  ALTER COLUMN "expiresAt" TYPE timestamp(3) USING "expiresAt"::timestamp;
