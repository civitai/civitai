-- Bulk Ban's email-domain census (getAccountsOnDomains in apps/moderator): every account on a
-- domain, newest first, paged by keyset on id, optionally narrowed by a normalized local-part
-- prefix. Replaces "User_email_domain_idx" (20260824120000), which was keyed on the domain alone
-- and partial on active accounts: it could not serve a census that includes banned accounts, and
-- "newest first" had to fetch and sort every match on the domain before taking a page.
--
-- Each expression is character-for-character what the query emits; an expression index is used
-- only when the predicate's text matches it. Reword either side alone and the lookup seq-scans
-- "User" with nothing failing to say so.
--
-- APPLY BY HAND, one statement at a time, NOT in a transaction block (CONCURRENTLY cannot run in
-- one), in a session with `SET lock_timeout = 0;` -- a lock timeout during a concurrent build
-- leaves an INVALID index behind, and IF NOT EXISTS then reports success on the invalid one.
-- Check for that before any retry:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;

-- 1. The census: equality on the domain, then id DESC in index order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_email_domain_id_idx"
  ON "User" ((lower(substring(email from '@(.+)$'))), id DESC);

-- 2. "Hide banned and deleted": the same walk over active accounts only. The predicate is the one
--    the query appends verbatim.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_email_domain_active_id_idx"
  ON "User" ((lower(substring(email from '@(.+)$'))), id DESC)
  WHERE "bannedAt" IS NULL AND "deletedAt" IS NULL;

-- 3. Local-part prefix on a domain: lower, cut at the first '+', drop '.', '-' and '_'.
--    text_pattern_ops so `LIKE 'abc%'` is a range scan whatever the database collation.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_email_domain_local_idx"
  ON "User" (
    (lower(substring(email from '@(.+)$'))),
    (regexp_replace(lower(split_part(split_part(email, '@', 1), '+', 1)), '[._-]', '', 'g')) text_pattern_ops
  );

-- 4. THEN, on the primary: Postgres has no statistics for an index expression until ANALYZE runs
--    after the index exists, and without them the planner ignores it (measured at 23.1 s on the
--    index this replaces).
ANALYZE "User";

-- 5. VERIFY all three by the flag, not the exit code:
--   SELECT indexrelid::regclass, indisvalid FROM pg_index
--   WHERE indexrelid IN ('"User_email_domain_id_idx"'::regclass,
--                        '"User_email_domain_active_id_idx"'::regclass,
--                        '"User_email_domain_local_idx"'::regclass);
--   If one is false: DROP INDEX CONCURRENTLY it and re-run its statement.

-- 6. Only once all three are valid and the planner takes them (EXPLAIN shows an Index Scan on
--    "User_email_domain_id_idx" with no Sort inside the lateral):
DROP INDEX CONCURRENTLY IF EXISTS "User_email_domain_idx";
