-- SearchUploadAlert: refused no-source search uploads, kept for the moderator read.
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database).
-- A human runs this file against the main civitai database, dev first, then production.
--
-- ORDER: deploy the writing code first; until the table exists, writes are logged as failed and
-- the moderator read errors.
--
-- Moderators read the recent rows; `search-upload-alert-purge` deletes old ones.
--
-- Additive and idempotent (`IF NOT EXISTS`). A new, empty table: no backfill, no foreign key
-- (a refusal record outlives the account it names), no lock on any existing table.
--
-- ROLLBACK: drop the table. The code then logs each write as failed; alerts are still sent.

SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS "SearchUploadAlert" (
  "id"         SERIAL         NOT NULL,
  "userId"     INTEGER        NOT NULL,
  "reason"     TEXT           NOT NULL,
  "workflowId" TEXT           NOT NULL,
  "createdAt"  TIMESTAMPTZ(6) NOT NULL DEFAULT now(),
  CONSTRAINT "SearchUploadAlert_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "SearchUploadAlert_createdAt_idx" ON "SearchUploadAlert" ("createdAt");

-- VERIFY THE SCHEMA. `IF NOT EXISTS` reports success either way. Must return exactly five rows:
-- id integer NO, userId integer NO, reason text NO, workflowId text NO,
-- createdAt timestamp with time zone NO.
--
--   SELECT column_name, data_type, is_nullable
--   FROM information_schema.columns
--   WHERE table_name = 'SearchUploadAlert'
--   ORDER BY ordinal_position;
--
-- And two indexes, SearchUploadAlert_pkey and SearchUploadAlert_createdAt_idx:
--
--   SELECT indexname FROM pg_indexes WHERE tablename = 'SearchUploadAlert' ORDER BY indexname;
