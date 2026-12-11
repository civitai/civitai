-- ============================================================
-- App Blocks: the artifact digest of the built output (record + shadow)
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database):
-- there is no `prisma migrate deploy` path. A human runs this file against the main civitai
-- database, dev first, then production.
--
-- 🔴 APPLY IT BEFORE TURNING ON the `app-blocks-artifact-digest` flag. The code tolerates the
-- columns being absent: all five are marked no-type in `schema.full.prisma`, so the generated
-- Prisma client never names them in a default SELECT / RETURNING (no P2022 on a deploy that lands
-- first), and every read and write is raw SQL in
-- `src/server/services/blocks/artifact-digest.service.ts`, which treats a missing column (42703)
-- as "nothing recorded". With the flag on and the columns missing, digests are simply not stored.
--
-- WHAT THE COLUMNS HOLD. The build pipeline computes a content digest of the built file tree
-- (`sha256:` + 64 hex; see `src/shared/utils/app-artifact-digest.ts`) and reports it on the
-- signed build callbacks:
--
--   reviewed_artifact_digest      the latest PASSED review build's output (what a moderator saw)
--   reviewed_artifact_source_sha  the review commit that build was built from
--   approved_artifact_digest      the reviewed digest frozen at approve; WRITE-ONCE (trigger below)
--   shipped_artifact_digest       the live build's output digest
--   app_blocks.current_artifact_digest  the digest the app serves after its last live deploy
--
-- In this phase NOTHING IS ENFORCED: the live deploy still rebuilds from source, and comparing
-- approved with shipped only measures whether the live build reproduced the reviewed bytes.
--
-- NULLABLE, NO DEFAULT, NO BACKFILL: NULL means "not recorded" (an older request, the flag off, or
-- a build that reported no digest). A backfill would claim someone reviewed bytes nobody did.
-- No index: read per request by primary key.
--
-- LOGICAL REPLICATION: neither table is in a logical publication as of 2026-12-10. Re-check
-- before applying, since a published table takes an ADD COLUMN on the subscriber first:
--   SELECT pubname, tablename FROM pg_publication_tables
--   WHERE tablename IN ('app_block_publish_requests', 'app_blocks');
--
-- Additive and idempotent (`IF NOT EXISTS`, `DROP ... IF EXISTS` before each re-created object).
-- Each ADD COLUMN is nullable with no default, so it is catalog-only (no table rewrite) and takes a
-- brief ACCESS EXCLUSIVE lock; `lock_timeout` makes it abort rather than queue behind a long
-- transaction. On `canceling statement due to lock timeout`, nothing in that statement applied:
-- re-run the file. The CHECK constraints are added NOT VALID and then validated: every existing
-- row is NULL in these columns, so the validation scan is cheap and takes only a SHARE UPDATE
-- EXCLUSIVE lock.
--
-- ROLLBACK: none needed for the code (it reads absent columns as "nothing recorded"). NEVER DROP
-- these columns: they are the only record of which bytes were approved.

SET lock_timeout = '3s';

ALTER TABLE "app_block_publish_requests"
  ADD COLUMN IF NOT EXISTS "reviewed_artifact_digest" TEXT,
  ADD COLUMN IF NOT EXISTS "reviewed_artifact_source_sha" TEXT,
  ADD COLUMN IF NOT EXISTS "approved_artifact_digest" TEXT,
  ADD COLUMN IF NOT EXISTS "shipped_artifact_digest" TEXT;

ALTER TABLE "app_blocks"
  ADD COLUMN IF NOT EXISTS "current_artifact_digest" TEXT;

-- Shape guards: a bad value fails loudly.
ALTER TABLE "app_block_publish_requests"
  DROP CONSTRAINT IF EXISTS "abpr_artifact_digest_shape";
ALTER TABLE "app_block_publish_requests"
  ADD CONSTRAINT "abpr_artifact_digest_shape" CHECK (
    ("reviewed_artifact_digest" IS NULL OR "reviewed_artifact_digest" ~ '^sha256:[0-9a-f]{64}$') AND
    ("approved_artifact_digest" IS NULL OR "approved_artifact_digest" ~ '^sha256:[0-9a-f]{64}$') AND
    ("shipped_artifact_digest" IS NULL OR "shipped_artifact_digest" ~ '^sha256:[0-9a-f]{64}$') AND
    ("reviewed_artifact_source_sha" IS NULL OR "reviewed_artifact_source_sha" ~ '^[0-9a-f]{40}$')
  ) NOT VALID;
ALTER TABLE "app_block_publish_requests" VALIDATE CONSTRAINT "abpr_artifact_digest_shape";

ALTER TABLE "app_blocks"
  DROP CONSTRAINT IF EXISTS "app_blocks_current_artifact_digest_shape";
ALTER TABLE "app_blocks"
  ADD CONSTRAINT "app_blocks_current_artifact_digest_shape" CHECK (
    "current_artifact_digest" IS NULL OR "current_artifact_digest" ~ '^sha256:[0-9a-f]{64}$'
  ) NOT VALID;
ALTER TABLE "app_blocks" VALIDATE CONSTRAINT "app_blocks_current_artifact_digest_shape";

-- Write-once approved digest: once set, no code path can re-point an approval.
CREATE OR REPLACE FUNCTION "abpr_approved_artifact_digest_write_once"() RETURNS TRIGGER AS $$
BEGIN
  IF OLD."approved_artifact_digest" IS NOT NULL
     AND NEW."approved_artifact_digest" IS DISTINCT FROM OLD."approved_artifact_digest" THEN
    RAISE EXCEPTION 'approved_artifact_digest is write-once (request %)', OLD."id";
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "abpr_approved_artifact_digest_write_once" ON "app_block_publish_requests";
CREATE TRIGGER "abpr_approved_artifact_digest_write_once"
  BEFORE UPDATE OF "approved_artifact_digest" ON "app_block_publish_requests"
  FOR EACH ROW EXECUTE FUNCTION "abpr_approved_artifact_digest_write_once"();

-- VERIFY THE SCHEMA. `IF NOT EXISTS` reports success either way. Must return exactly five rows,
-- all `is_nullable = YES`, `data_type = text`, `column_default` NULL:
--
--   SELECT table_name, column_name, is_nullable, data_type, column_default
--   FROM information_schema.columns
--   WHERE (table_name = 'app_block_publish_requests' AND column_name LIKE '%artifact%')
--      OR (table_name = 'app_blocks' AND column_name = 'current_artifact_digest')
--   ORDER BY table_name, column_name;
--
-- The drift check does not cover check constraints or triggers; verify them directly. Two rows,
-- both `convalidated = true`:
--
--   SELECT conname, convalidated FROM pg_constraint
--   WHERE conname IN ('abpr_artifact_digest_shape', 'app_blocks_current_artifact_digest_shape');
--
-- One row:
--
--   SELECT tgname FROM pg_trigger WHERE tgname = 'abpr_approved_artifact_digest_write_once';
