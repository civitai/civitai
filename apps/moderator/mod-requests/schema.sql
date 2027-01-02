-- Requests from agents to moderators, answered on `/requests`: one row per request, one per answer.
--
-- Lives in the `internal_tools` database (MODERATOR_DATABASE_URL), beside `page_access_change`.
-- Typed by hand in `src/lib/server/mod-requests.service.ts`; `mod-requests.pglite.test.ts` applies this file.
--
-- 🔴 APPLIED BY HAND, in each environment, AS THE APPLICATION ROLE (`internal_tools`), so the app owns the
-- tables. Applied as `postgres` they are postgres-owned and the app cannot write them.
--
--   psql "$MODERATOR_DATABASE_URL" -f apps/moderator/mod-requests/schema.sql
--
-- Answers name moderators, so no other role gets rights here. Kept for one year after a request closes
-- (`COALESCE(closed_at, expires_at)`), then deleted with its answers, unless Legal holds it.
-- Idempotent: safe to re-run.

\set ON_ERROR_STOP on

BEGIN;

CREATE TABLE IF NOT EXISTS mod_request (
  id               bigserial   PRIMARY KEY,
  -- The caller's own name for the request, so a retried create cannot ask twice.
  key              text        NOT NULL UNIQUE,
  created_by       text        NOT NULL,
  title            text        NOT NULL,
  body             text        NOT NULL,
  -- [{ label, url }]
  links            jsonb       NOT NULL DEFAULT '[]',
  -- [{ id, label }]
  options          jsonb       NOT NULL,
  answers_needed   integer     NOT NULL DEFAULT 1 CHECK (answers_needed BETWEEN 1 AND 5),
  -- Set: only this moderator sees the request. Main-database "User".id.
  assigned_user_id integer,
  allow_note       boolean     NOT NULL DEFAULT true,
  due_at           timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- Nobody answered in time: from here on the request counts as closed, with `closed_at` still null.
  expires_at       timestamptz NOT NULL DEFAULT now() + interval '30 days',
  closed_at        timestamptz,
  close_reason     text        CHECK (close_reason IN ('answered', 'withdrawn')),
  CHECK ((closed_at IS NULL) = (close_reason IS NULL)),
  CHECK (assigned_user_id IS NULL OR answers_needed = 1)
);

CREATE INDEX IF NOT EXISTS mod_request_open_idx ON mod_request (due_at) WHERE closed_at IS NULL;

-- 🔴 APPEND-ONLY. A changed answer is a new row; a moderator's latest row is their answer.
CREATE TABLE IF NOT EXISTS mod_request_answer (
  id         bigserial   PRIMARY KEY,
  request_id bigint      NOT NULL REFERENCES mod_request (id),
  user_id    integer     NOT NULL,
  username   text        NOT NULL,
  option_id  text        NOT NULL,
  note       text        NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mod_request_answer_request_idx ON mod_request_answer (request_id, user_id, id);

CREATE OR REPLACE FUNCTION mod_request_answer_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'mod_request_answer is append-only';
END
$$;

DROP TRIGGER IF EXISTS mod_request_answer_no_update ON mod_request_answer;
CREATE TRIGGER mod_request_answer_no_update BEFORE UPDATE ON mod_request_answer
  FOR EACH ROW EXECUTE FUNCTION mod_request_answer_append_only();

COMMIT;
