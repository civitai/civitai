-- app_block_pushes: one new table, no existing table changes (app-block-push-ledger.service.ts).
--
-- ⚠️ MANUAL APPLY, per environment (psql / retool). Apply BEFORE deploying the code that reads it.
-- The code tolerates a missing table (writes log and skip, the check is skipped), but the gate is
-- only on once the table exists.
-- Dry run: BEGIN; <this file without its own BEGIN and COMMIT>; ROLLBACK;
--
-- Idempotent: a re-run is a no-op.

BEGIN;

CREATE TABLE IF NOT EXISTS app_block_pushes (
  id             BIGSERIAL PRIMARY KEY,
  slug           TEXT NOT NULL,
  before_sha     TEXT,
  after_sha      TEXT NOT NULL,
  pusher_user_id INTEGER,
  created_at     TIMESTAMPTZ(6) NOT NULL DEFAULT now()
);

-- The gate reads one app's rows in id order.
CREATE INDEX IF NOT EXISTS app_block_pushes_slug_id_idx
  ON app_block_pushes (slug, id);

-- A webhook redelivery is the same (slug, before, after, pusher): the insert's ON CONFLICT DO
-- NOTHING drops it. NULLs are folded so a platform push (no pusher) dedupes too.
CREATE UNIQUE INDEX IF NOT EXISTS app_block_pushes_delivery_key
  ON app_block_pushes (slug, COALESCE(before_sha, ''), after_sha, COALESCE(pusher_user_id, 0));

COMMIT;
