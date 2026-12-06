-- One row per image a moderator ran through the V3 Lab (`/images/v3-lab`). It is the audit record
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
  image_id         integer     NOT NULL,
  -- The head the score was taken with (ratingHeadSha).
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
  breaker_reset_by integer
);

CREATE INDEX IF NOT EXISTS v3_lab_run_moderator_created ON v3_lab_run (moderator_id, created_at);
CREATE INDEX IF NOT EXISTS v3_lab_run_created ON v3_lab_run (created_at);
CREATE INDEX IF NOT EXISTS v3_lab_run_tripped ON v3_lab_run (id) WHERE tripped AND breaker_reset_at IS NULL;
