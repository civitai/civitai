-- ============================================================
-- App Blocks: the GitHub repository an app's owner linked for submits from GitHub Actions
-- ============================================================
-- NOT AUTO-APPLIED. Migrations in this repo are applied by hand (see CLAUDE.md -> Database):
-- there is no `prisma migrate deploy` path. A human runs this file against the main civitai
-- database, dev first, then production.
--
-- WHAT IT IS FOR. App Blocks author actions refuse personal API keys. The one exception is a
-- submit from GitHub Actions (the `civitai/app-submit-action` Action) whose verified GitHub
-- Actions OIDC token comes from the repository the app's OWNER linked here. The owner links a
-- repository on the app's edit page, from a refused run's verified repository; nothing else
-- writes these columns.
--
--   actions_repository_id                  GitHub's numeric repository id (survives a rename)
--   actions_repository_owner_id            GitHub's numeric owner id (changes on a transfer)
--   actions_repository                     `owner/repo` when linked, for display only
--   actions_repository_linked_by_user_id   the owner who linked it
--   actions_repository_linked_at           when
--
-- The code tolerates the columns being absent: they are no-type in `schema.full.prisma`, so the
-- generated Prisma client never names them in a default SELECT / RETURNING, and every read and
-- write is raw SQL in `src/server/services/blocks/actions-repository-link.service.ts`, which reads a
-- missing column (42703) as "no link". Until this is applied a personal API key cannot submit
-- from GitHub Actions at all, and the edit page says linking is not available yet.
--
-- NULLABLE, NO DEFAULT, NO BACKFILL: NULL means no link. No index: read by primary key.
--
-- Additive and idempotent (`IF NOT EXISTS`). Nullable with no default, so each ADD COLUMN is
-- catalog-only (no table rewrite). It takes a brief ACCESS EXCLUSIVE lock on `app_blocks`;
-- `lock_timeout` makes it abort rather than queue behind a long transaction. On
-- `canceling statement due to lock timeout`, nothing was applied: re-run.
--
-- ROLLBACK: none needed for the code (absent columns read as "no link"). Dropping them unlinks
-- every app.

SET lock_timeout = '3s';

ALTER TABLE "app_blocks"
  ADD COLUMN IF NOT EXISTS "actions_repository_id" TEXT,
  ADD COLUMN IF NOT EXISTS "actions_repository_owner_id" TEXT,
  ADD COLUMN IF NOT EXISTS "actions_repository" TEXT,
  ADD COLUMN IF NOT EXISTS "actions_repository_linked_by_user_id" INTEGER,
  ADD COLUMN IF NOT EXISTS "actions_repository_linked_at" TIMESTAMPTZ(6);

-- VERIFY THE SCHEMA. `IF NOT EXISTS` reports success either way. Must return exactly five rows,
-- all `is_nullable = YES`, `column_default` NULL:
--
--   SELECT column_name, is_nullable, data_type, column_default
--   FROM information_schema.columns
--   WHERE table_name = 'app_blocks'
--     AND column_name LIKE 'actions_repository%'
--   ORDER BY column_name;
