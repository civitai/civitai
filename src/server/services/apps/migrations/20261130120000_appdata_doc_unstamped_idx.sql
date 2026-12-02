-- App Blocks document store: a partial index on the documents with no `schema_major`.
-- MANUAL-APPLY migration.
--
-- TARGET DATABASE: the App Blocks datastore, the same one
--   `20261013120000_appdata_document_store.sql` and `20261106130000_appdata_doc_schema_major.sql`
--   were applied to (NOT the main civitai database). Apply it by hand (psql) as the role that owns
--   the `appdata` tables, once per environment, AFTER `20261106130000_appdata_doc_schema_major.sql`
--   (it names that column). Nothing applies this automatically.
--
-- WHAT IT ADDS: an index of exactly the unstamped documents, keyed like the table's primary key
--   (`app_id, ns, coll, scope_uid, key`), so "does this collection still hold an unstamped
--   document" (`hasUnstampedDocuments`: the stamp sweep's hourly check and the serve-time approve
--   guard) is an index probe, and the sweep's keyset page (`SQL_UNSTAMPED_PAGE`: ordered by
--   `scope_uid, key` after a cursor, with a LIMIT) reads the next rows in index order instead of
--   fetching, filtering and sorting every remaining unstamped row. `key` is `COLLATE "C"`, as the
--   cursor's comparison is. The store reads the same way with or without it.
--
-- SIZE: only the apps the stamp sweep runs for (`app-blocks-storage-stamp-backfill` on) get
--   stamped, so every other app's legacy unstamped documents STAY in this index. Before applying,
--   count them on the datastore to size the build:
--   SELECT count(*) FROM appdata.doc WHERE schema_major IS NULL;
--
-- CONCURRENTLY, so writes are not blocked while it builds; that also means it CANNOT run inside a
--   transaction block (no BEGIN/COMMIT here, and not through a client that wraps statements in
--   one), which is why it is a file of its own. If a build is interrupted it leaves an INVALID
--   index: drop it (see ROLLBACK) and re-run.
--
-- IDEMPOTENT: IF NOT EXISTS. ROLLBACK: `20261130120000_appdata_doc_unstamped_idx.down.sql`.

CREATE INDEX CONCURRENTLY IF NOT EXISTS doc_unstamped_idx
  ON appdata.doc (app_id, ns, coll, scope_uid, key)
  WHERE schema_major IS NULL;
