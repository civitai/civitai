-- Rollback of `20261130120000_appdata_doc_unstamped_idx.sql`: drop the partial index of unstamped
-- documents. MANUAL-APPLY, on the App Blocks datastore. CONCURRENTLY, so it cannot run inside a
-- transaction block. The store reads the same way without it, only slower. IDEMPOTENT.

DROP INDEX CONCURRENTLY IF EXISTS appdata.doc_unstamped_idx;
