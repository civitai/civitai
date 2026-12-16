-- ============================================================
-- Recipe runner: the runner authorization handle (auth hub grant `urn:civitai:grant:runner`)
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database): a
-- human runs this file against each writable environment, dev first, then production.
--
-- APPLY IT BEFORE the auth hub deploy that carries the runner grant. Every object here is
-- `@no-type` in `schema.full.prisma`, so neither the Prisma client nor the Kysely types name it.
--
--   "ApiKey_mintOrigin_check"                    Re-created with 'runner_authorization' added: the
--                                                mint origin of an access token the runner grant
--                                                issues.
--   runner_run_authorizations.handle_hash        Lowercase hex SHA-256 of the authorization's
--                                                handle. NULL until the runner first sees the
--                                                authorization; the hub refuses the grant while it
--                                                is NULL.
--   runner_authorization_handles                 The handle, encrypted for the runner: AES-256-GCM
--                                                ciphertext with its 16-byte tag appended, the
--                                                12-byte IV, and the key version. One row per
--                                                authorization, removed with it. `updated_at`
--                                                moves when the handle is regenerated.
--
-- Idempotent: re-running either part is a no-op once it has applied.
--
-- Two parts:
-- 1. One transaction behind a short lock_timeout, so a waiting ALTER does not queue the readers of
--    "ApiKey". The constraint is re-added NOT VALID (no scan under the lock). On a timeout nothing
--    is applied; re-run it.
-- 2. After Part 1 has committed: VALIDATE scans "ApiKey" under SHARE UPDATE EXCLUSIVE, which blocks
--    neither reads nor writes. Every existing row already satisfies the wider list.
--
-- ROLLBACK: nothing reads these until the hub's runner grant is used. The table and column can be
-- dropped after that code is reverted; the wider CHECK can stay.

-- Part 1
BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = '"ApiKey"'::regclass
       AND conname = 'ApiKey_mintOrigin_check'
       AND pg_get_constraintdef(oid) LIKE '%runner_authorization%'
  ) THEN
    ALTER TABLE "ApiKey" DROP CONSTRAINT IF EXISTS "ApiKey_mintOrigin_check";
    ALTER TABLE "ApiKey" ADD CONSTRAINT "ApiKey_mintOrigin_check"
      CHECK ("mintOrigin" IS NULL OR "mintOrigin" IN
        ('app_token', 'auth_code', 'refresh', 'device_code', 'client_credentials',
         'runner_authorization'))
      NOT VALID;
  END IF;
END $$;

ALTER TABLE runner_run_authorizations ADD COLUMN IF NOT EXISTS handle_hash TEXT NULL;

CREATE TABLE IF NOT EXISTS runner_authorization_handles (
  authorization_id TEXT        PRIMARY KEY
                               REFERENCES runner_run_authorizations(id) ON DELETE CASCADE,
  ciphertext       BYTEA       NOT NULL,
  iv               BYTEA       NOT NULL CHECK (octet_length(iv) = 12),
  key_version      INTEGER     NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;

-- Part 2
ALTER TABLE "ApiKey" VALIDATE CONSTRAINT "ApiKey_mintOrigin_check";

-- ------------------------------------------------------------
-- Verification (read-only). Expect one constraint with convalidated = t whose definition lists
-- runner_authorization, handle_hash = 1, and handles_table = 1.
-- ------------------------------------------------------------
-- SELECT conname, convalidated, pg_get_constraintdef(oid)
--   FROM pg_constraint
--  WHERE conrelid = '"ApiKey"'::regclass
--    AND conname = 'ApiKey_mintOrigin_check';
-- SELECT count(*) AS handle_hash
--   FROM information_schema.columns
--  WHERE table_schema = current_schema()
--    AND table_name = 'runner_run_authorizations'
--    AND column_name = 'handle_hash';
-- SELECT count(*) AS handles_table
--   FROM information_schema.tables
--  WHERE table_schema = current_schema()
--    AND table_name = 'runner_authorization_handles';
