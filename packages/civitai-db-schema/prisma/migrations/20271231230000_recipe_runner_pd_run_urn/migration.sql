-- The data.civitai.com recipe-run a runner attempt mirrors, so the reconciler can write the run's
-- final state back. Set by the recipe runner loop after submit.
-- Nullable, no backfill: attempts before this column have no recipe-run, and the reconciler skips them.
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE runner_run_attempts ADD COLUMN IF NOT EXISTS pd_run_urn TEXT;
COMMIT;
