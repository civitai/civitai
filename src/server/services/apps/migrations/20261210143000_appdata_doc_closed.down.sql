-- Rollback of `20261210143000_appdata_doc_closed.sql`. Revert the code that reads the table
-- FIRST: a store that has already found the table rethrows a missing-table error until its next
-- probe. Every closed key reopens.
BEGIN;
SET LOCAL lock_timeout = '1s';
DROP TABLE IF EXISTS appdata.doc_closed;
COMMIT;
