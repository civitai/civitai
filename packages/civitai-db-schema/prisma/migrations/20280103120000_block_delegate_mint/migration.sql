-- Delegated agent access to one App Block: a Civitai-owned OAuth client bound to one app, whose
-- token mints a block token for that app on the user's offline grant (docs/features/app-blocks
-- delegate mint). Additive only: two new tables, nothing existing changes. Apply by hand BEFORE the
-- code that names them ships.
BEGIN;
SET LOCAL lock_timeout = '2s';

-- One delegate client per app, written only by Civitai admins. A suspended binding mints nothing
-- and refuses every request a live token makes. Separate from runner_client_bindings: a client
-- with a runner binding is issued runner tokens, and app_block_id is unique there.
CREATE TABLE IF NOT EXISTS block_delegate_bindings (
  client_id          TEXT        PRIMARY KEY REFERENCES "OauthClient"(id) ON DELETE CASCADE,
  app_block_id       TEXT        NOT NULL REFERENCES app_blocks(id) ON DELETE CASCADE,
  status             TEXT        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_by_user_id INTEGER     NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  suspended_at       TIMESTAMPTZ,
  suspended_reason   TEXT,
  CHECK ((status = 'suspended') = (suspended_at IS NOT NULL))
);

-- One row per delegate-token submit. Postgres is authoritative for a delegate client's spend: the
-- consent's offline cap is the sum of these rows over the cap's rolling period. States as
-- runner_run_attempts.
CREATE TABLE IF NOT EXISTS block_delegate_attempts (
  attempt_id         TEXT        PRIMARY KEY,
  user_id            INTEGER     NOT NULL REFERENCES "User"(id) ON DELETE CASCADE,
  delegate_client_id TEXT        NOT NULL,
  app_block_id       TEXT        NOT NULL,
  state              TEXT        NOT NULL CHECK (state IN
                       ('reserved', 'submitting', 'unknown', 'submitted', 'settled', 'refunded', 'failed')),
  reserved_amount    INTEGER     NOT NULL CHECK (reserved_amount > 0),
  charged_amount     INTEGER     CHECK (charged_amount >= 0),
  workflow_id        TEXT,
  -- Written when the submit returns or fails ambiguously; the reconciler finds a lost workflow by it.
  external_id        TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS block_delegate_attempts_user_client_created_idx
  ON block_delegate_attempts (user_id, delegate_client_id, created_at);
-- The reconciler reads attempts by state.
CREATE INDEX IF NOT EXISTS block_delegate_attempts_open_state_idx
  ON block_delegate_attempts (state, updated_at)
  WHERE state IN ('reserved', 'submitting', 'unknown', 'submitted');
CREATE INDEX IF NOT EXISTS block_delegate_attempts_workflow_idx
  ON block_delegate_attempts (workflow_id) WHERE workflow_id IS NOT NULL;

COMMIT;
