-- Civchan auto-hang lists the players who turned her on every minute (tree-farm/auto-hang.service.ts,
-- autoHangOnSql). This partial index holds only them, so that read never scans "User". The WHERE must
-- stay the exact text autoHangOnSql emits, or the planner cannot use it.
-- CONCURRENTLY: run outside a transaction.
-- IF NOT EXISTS also skips an INVALID index left by an interrupted build; after applying, check
-- pg_index.indisvalid, and if false, DROP INDEX CONCURRENTLY and run this again. The job's run flag
-- stays off until it reads true.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "User_treeFarmAutoHang_idx" ON "User" (id) WHERE ((settings -> 'treeFarmAutoHang') ->> 'treefarm2026') = 'true';
