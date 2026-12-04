-- Crucible starting images: a Crucible can name up to 4 images (ImageConnection rows with
-- entityType 'CrucibleStartingImage', no schema change) that entrants must edit, and a background
-- job checks each entry against them.
--
--   Crucible.startingImageMode       'shadow' | 'flag' | 'enforce'; NULL = no check (every row today).
--   Crucible.startingImageNsfwLevel  bitwise OR of the starting images' nsfwLevel; 0 = none.
--   CrucibleEntry.reference*         the check's verdict, tries, time and detail; NULL / 0 until checked.
--
-- HAND-APPLIED. Apply, and read back, BEFORE the release that ships the regenerated client: Prisma
-- returns every scalar from a Crucible or CrucibleEntry create/update without a select, so writes
-- fail while a column is missing. Read-back must return 6:
--   SELECT count(*) FROM information_schema.columns
--   WHERE (table_name = 'Crucible' AND column_name IN ('startingImageMode', 'startingImageNsfwLevel'))
--      OR (table_name = 'CrucibleEntry' AND column_name IN
--          ('referenceVerdict', 'referenceAttempts', 'referenceCheckedAt', 'referenceDetail'));
--
-- Constant defaults and NOT VALID checks, so nothing scans or rewrites either table. Each ALTER
-- still takes a brief ACCESS EXCLUSIVE lock: re-run the file on a lock timeout (it is idempotent).
--
-- No index: the job selects the few Crucibles with startingImageMode set, then their entries
-- through the existing CrucibleEntry(crucibleId) indexes.
--
-- Never drop these columns while a release carrying the regenerated client is live. To revert after
-- that release is gone:
--   ALTER TABLE "Crucible" DROP CONSTRAINT IF EXISTS "Crucible_startingImageMode_check";
--   ALTER TABLE "Crucible" DROP COLUMN IF EXISTS "startingImageMode";
--   ALTER TABLE "Crucible" DROP COLUMN IF EXISTS "startingImageNsfwLevel";
--   ALTER TABLE "CrucibleEntry" DROP CONSTRAINT IF EXISTS "CrucibleEntry_referenceVerdict_check";
--   ALTER TABLE "CrucibleEntry" DROP COLUMN IF EXISTS "referenceVerdict";
--   ALTER TABLE "CrucibleEntry" DROP COLUMN IF EXISTS "referenceAttempts";
--   ALTER TABLE "CrucibleEntry" DROP COLUMN IF EXISTS "referenceCheckedAt";
--   ALTER TABLE "CrucibleEntry" DROP COLUMN IF EXISTS "referenceDetail";

BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "Crucible" ADD COLUMN IF NOT EXISTS "startingImageMode" TEXT;
ALTER TABLE "Crucible" ADD COLUMN IF NOT EXISTS "startingImageNsfwLevel" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Crucible" DROP CONSTRAINT IF EXISTS "Crucible_startingImageMode_check";
ALTER TABLE "Crucible" ADD CONSTRAINT "Crucible_startingImageMode_check"
  CHECK ("startingImageMode" IN ('shadow', 'flag', 'enforce')) NOT VALID;

ALTER TABLE "CrucibleEntry" ADD COLUMN IF NOT EXISTS "referenceVerdict" TEXT;
ALTER TABLE "CrucibleEntry" ADD COLUMN IF NOT EXISTS "referenceAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "CrucibleEntry" ADD COLUMN IF NOT EXISTS "referenceCheckedAt" TIMESTAMP(3);
ALTER TABLE "CrucibleEntry" ADD COLUMN IF NOT EXISTS "referenceDetail" JSONB;
ALTER TABLE "CrucibleEntry" DROP CONSTRAINT IF EXISTS "CrucibleEntry_referenceVerdict_check";
ALTER TABLE "CrucibleEntry" ADD CONSTRAINT "CrucibleEntry_referenceVerdict_check"
  CHECK ("referenceVerdict" IN ('pass', 'fail', 'unscored')) NOT VALID;

COMMIT;
