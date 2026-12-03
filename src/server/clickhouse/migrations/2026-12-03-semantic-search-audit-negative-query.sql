-- `semanticSearchAudit.negativeQuery` — ClickHouse DDL.
--
-- 🔴 MANUAL. Apply by hand BEFORE the `moreLikeThisText` Flipt flag is turned on for anyone. The
-- writer sends the key only on a "More like this" search steered away from a text (Less of), and
-- the insert skips unknown fields, so a release live before the column exists loses that text,
-- never a batch. The same setting would also hide a misspelled key; the audit service's tests pin
-- the row's keys to this table's columns instead.
--
-- Values: the "Less of" text of a steered "More like this" search. Empty on every other row.
--
-- Verify, AFTER applying:
--
--   SELECT name, type, default_expression FROM system.columns
--   WHERE database = 'default' AND table = 'semanticSearchAudit' AND name = 'negativeQuery';
--     -- one row: String, default ''.
--
-- Positive control once the flag is on and a moderator has run a steered search:
--
--   SELECT searchPath, countIf(negativeQuery != ''), count() FROM default.semanticSearchAudit
--   WHERE time > now() - INTERVAL 1 HOUR GROUP BY searchPath;
--     -- 'served' must be non-zero (otherwise capture is off, and nothing here can show).
--     -- 'steered' > 0 after a steered search; a non-zero negativeQuery count after a Less of.
--
-- Rollback, in this order: turn the `more-like-this-text` Flipt flag off, roll the site release
-- back, then `ALTER TABLE default.semanticSearchAudit DROP COLUMN negativeQuery`.

-- No trailing semicolon and nothing after the statement: ClickHouse rejects the file as a
-- multi-statement query otherwise, so it can be run as-is.
ALTER TABLE default.semanticSearchAudit
  ADD COLUMN IF NOT EXISTS `negativeQuery` String DEFAULT '' AFTER `query`
