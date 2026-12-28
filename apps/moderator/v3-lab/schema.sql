-- One row per source (a Civitai image or a link) a moderator ran through the V3 Lab (`/images/v3-lab`). It is the audit record
-- and the count the rate limits and the breaker are taken from. It holds no score and no vector.
--
-- Lives in the `internal_tools` database (MODERATOR_DATABASE_URL), beside `image_scan_probe_run`.
--
-- 🔴 APPLIED BY HAND, in each environment, AS THE APPLICATION ROLE (`internal_tools`), BEFORE the
-- release that ships the code: the Lab refuses to submit anything it cannot record.
--
--   psql "$MODERATOR_DATABASE_URL" -f apps/moderator/v3-lab/schema.sql
--
-- Idempotent: safe to re-run.

\set ON_ERROR_STOP on

-- Written `pending` BEFORE the submit, then `submitted` (with its workflow) or `submit-failed`.
-- An id the Lab will not score is written `refused` and never submitted.
CREATE TABLE IF NOT EXISTS v3_lab_run (
  id               bigserial   PRIMARY KEY,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- 🔴 The user ID, never a username — a username is reassignable.
  moderator_id     integer     NOT NULL,
  -- Null for a link.
  image_id         integer,
  source           text        NOT NULL DEFAULT 'civitai',
  -- A link's host; never the link itself.
  source_host      text,
  -- Every live head the scores were taken with, `name@sha` (ratingHeadSha), comma-separated.
  head_sha         text        NOT NULL,
  status           text        NOT NULL DEFAULT 'pending'
                   CONSTRAINT v3_lab_run_status_valid CHECK (status IN ('pending', 'submitted', 'submit-failed', 'refused')),
  workflow_id      text,
  -- The orchestrator's terminal status, or one the Lab records itself (`unknown-submit`, `abandoned`).
  workflow_status  text,
  completed_at     timestamptz,
  -- 🔴 A submit whose outcome is unknown may have run and spent: no further run while any tripped
  -- row has no reset.
  tripped          boolean     NOT NULL DEFAULT false,
  breaker_reset_at timestamptz,
  breaker_reset_by integer,
  -- The reading was mature and minor at once.
  csam_class_flag  boolean     NOT NULL DEFAULT false,
  -- 🔴 SHA-256 of a flagged link's bytes, only on a flagged row; cleared after one year
  -- (`purgeExpiredUploadHashes`).
  upload_sha256    text
);

-- The same columns for a table created by an earlier copy of this file.
ALTER TABLE v3_lab_run ALTER COLUMN image_id DROP NOT NULL;
ALTER TABLE v3_lab_run ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'civitai';
ALTER TABLE v3_lab_run ADD COLUMN IF NOT EXISTS source_host text;
ALTER TABLE v3_lab_run ADD COLUMN IF NOT EXISTS csam_class_flag boolean NOT NULL DEFAULT false;
ALTER TABLE v3_lab_run ADD COLUMN IF NOT EXISTS upload_sha256 text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'v3_lab_run_source_valid') THEN
    ALTER TABLE v3_lab_run ADD CONSTRAINT v3_lab_run_source_valid CHECK (
      (source = 'civitai' AND image_id IS NOT NULL AND source_host IS NULL)
      OR (source = 'url' AND image_id IS NULL AND source_host <> ''));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'v3_lab_run_hash_flagged') THEN
    ALTER TABLE v3_lab_run ADD CONSTRAINT v3_lab_run_hash_flagged CHECK (
      upload_sha256 IS NULL OR (csam_class_flag AND source = 'url' AND upload_sha256 ~ '^[0-9a-f]{64}$'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS v3_lab_run_moderator_created ON v3_lab_run (moderator_id, created_at);
CREATE INDEX IF NOT EXISTS v3_lab_run_created ON v3_lab_run (created_at);
CREATE INDEX IF NOT EXISTS v3_lab_run_tripped ON v3_lab_run (id) WHERE tripped AND breaker_reset_at IS NULL;
CREATE INDEX IF NOT EXISTS v3_lab_run_hash_kept ON v3_lab_run (created_at) WHERE upload_sha256 IS NOT NULL;
