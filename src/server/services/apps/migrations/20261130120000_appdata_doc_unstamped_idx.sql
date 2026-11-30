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
--   prefix, so "does this collection still hold an unstamped document" (`hasUnstampedDocuments`:
--   the stamp sweep's hourly check and the serve-time approve guard) and the sweep's page read are
--   index probes, not scans of the collection. Once a collection is stamped the index holds none of
--   its rows, so it stays small. The store reads the same way with or without it.
--
-- CONCURRENTLY, so writes are not blocked while it builds; that also means it CANNOT run inside a
--   transaction block (no BEGIN/COMMIT here, and not through a client that wraps statements in
--   one), which is why it is a file of its own. If a build is interrupted it leaves an INVALID
--   index: drop it (see ROLLBACK) and re-run.
--
-- IDEMPOTENT: IF NOT EXISTS. ROLLBACK: `20261130120000_appdata_doc_unstamped_idx.down.sql`.

CREATE INDEX CONCURRENTLY IF NOT EXISTS doc_unstamped_idx
  ON appdata.doc (app_id, ns, coll)
  WHERE schema_major IS NULL;
