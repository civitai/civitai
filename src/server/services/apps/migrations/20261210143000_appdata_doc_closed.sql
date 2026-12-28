-- App Blocks document store: CLOSED KEYS, the shared-document keys a moderator deleted.
-- MANUAL-APPLY migration.
--
-- TARGET DATABASE: the App Blocks datastore, the same one
--   `20261013120000_appdata_document_store.sql` was applied to (NOT the main civitai
--   database). Apply it by hand (psql) as the role that owns the `appdata` tables, once per
--   environment. Nothing applies this automatically.
--
-- WHAT IT ADDS: `appdata.doc_closed`, one row per (app, namespace, collection, key) of a shared
--   document a moderator deleted. While the row exists, a write that would create that key is
--   refused. `closed_by` is the moderator; `author_uid` the deleted document's author (NULL for
--   a document no user authored, and after the author's account is wiped). A moderator release
--   deletes the row. An author's own delete writes none.
--
-- ROW-LEVEL SECURITY: the policies every other `appdata` table has: the (app, namespace) scope,
--   and review maintenance's read and delete (a review namespace's rows are purged with its
--   request). The existing grants do not reach a table created after them, so it is granted here.
--
-- ROLLOUT ORDER: safe before or after the code ships. Until this is applied the store finds the
--   table missing (a savepoint probe in `doc-store.ts`) and behaves as before it. Once applied,
--   the store finds it within a minute, with no restart.
--
-- IDEMPOTENT: IF NOT EXISTS, DROP POLICY IF EXISTS before CREATE POLICY, and a GRANT that is
--   already held is a no-op. ROLLBACK: revert the code first, then run the sibling
--   `20261210143000_appdata_doc_closed.down.sql`.

BEGIN;
SET LOCAL lock_timeout = '1s';

CREATE TABLE IF NOT EXISTS appdata.doc_closed (
  app_id     text COLLATE "C" NOT NULL,
  ns         text COLLATE "C" NOT NULL,
  coll       text COLLATE "C" NOT NULL,
  key        text COLLATE "C" NOT NULL,
  closed_at  timestamptz NOT NULL DEFAULT now(),
  closed_by  integer NOT NULL,
  author_uid integer,
  CONSTRAINT doc_closed_scope_nonempty CHECK (app_id <> '' AND ns <> ''),
  CONSTRAINT doc_closed_pkey PRIMARY KEY (app_id, ns, coll, key)
);

ALTER TABLE appdata.doc_closed ENABLE ROW LEVEL SECURITY;
ALTER TABLE appdata.doc_closed FORCE ROW LEVEL SECURITY;
-- As in the document-store migration: NULLIF folds an unset or ended setting to NULL, so the
-- predicate is NULL and the row invisible, the write refused.
DROP POLICY IF EXISTS appdata_scope ON appdata.doc_closed;
CREATE POLICY appdata_scope ON appdata.doc_closed
  USING (app_id = NULLIF(current_setting('appdata.app_id', true), '')
    AND ns = NULLIF(current_setting('appdata.ns', true), ''))
  WITH CHECK (app_id = NULLIF(current_setting('appdata.app_id', true), '')
    AND ns = NULLIF(current_setting('appdata.ns', true), ''));
DROP POLICY IF EXISTS appdata_review_read ON appdata.doc_closed;
CREATE POLICY appdata_review_read ON appdata.doc_closed FOR SELECT
  USING (current_setting('appdata.review_maintenance', true) = 'on'
    AND ns LIKE 'rev:%'
    AND app_id = NULLIF(current_setting('appdata.app_id', true), ''));
DROP POLICY IF EXISTS appdata_review_delete ON appdata.doc_closed;
CREATE POLICY appdata_review_delete ON appdata.doc_closed FOR DELETE
  USING (current_setting('appdata.review_maintenance', true) = 'on'
    AND ns LIKE 'rev:%'
    AND app_id = NULLIF(current_setting('appdata.app_id', true), ''));

GRANT SELECT, INSERT, UPDATE, DELETE ON appdata.doc_closed TO appdata_rw;

COMMIT;
