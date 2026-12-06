-- The two-judge starting-image check stores 'disputed' when its judges disagree.
BEGIN;

ALTER TABLE "CrucibleEntry" DROP CONSTRAINT IF EXISTS "CrucibleEntry_referenceVerdict_check";
ALTER TABLE "CrucibleEntry" ADD CONSTRAINT "CrucibleEntry_referenceVerdict_check"
  CHECK ("referenceVerdict" IN ('pass', 'fail', 'unscored', 'disputed')) NOT VALID;

COMMIT;
