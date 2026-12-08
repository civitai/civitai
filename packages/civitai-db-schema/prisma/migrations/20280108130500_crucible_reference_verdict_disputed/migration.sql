-- The two-judge starting-image check stores 'disputed' when its judges disagree.
--
-- HAND-APPLIED, before the crucible-starting-images-judge flag is switched to luna+qwen-agree
-- (nothing writes 'disputed' before then). Idempotent: re-run it on a lock timeout. Re-running
-- 20271231170000_crucible_starting_images after this narrows the constraint again; re-run this one
-- after it. Read-back: pg_get_constraintdef of CrucibleEntry_referenceVerdict_check lists 'disputed'.
BEGIN;
SET LOCAL lock_timeout = '3s';

ALTER TABLE "CrucibleEntry" DROP CONSTRAINT IF EXISTS "CrucibleEntry_referenceVerdict_check";
ALTER TABLE "CrucibleEntry" ADD CONSTRAINT "CrucibleEntry_referenceVerdict_check"
  CHECK ("referenceVerdict" IN ('pass', 'fail', 'unscored', 'disputed')) NOT VALID;

COMMIT;
