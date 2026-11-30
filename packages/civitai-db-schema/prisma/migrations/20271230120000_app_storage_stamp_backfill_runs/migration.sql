-- App Blocks: App Storage STAMP BACKFILL runs — one row per (app block, collection) whose
-- unstamped production documents the backfill stamps with the schema major inferred from their
-- last write (`storage-stamp-backfill.service.ts`, flag `app-blocks-storage-stamp-backfill`).
--
-- NOT AUTO-APPLIED: a human runs this file by hand (see CLAUDE.md -> Database) against the MAIN
-- database (the one `app_blocks` lives in, like `20271213120000_app_storage_erase_runs`), dev
-- first, then production. Order relative to the code is free: until the table exists, the
-- `run-storage-stamp-backfill` job finds nothing to do.
--
-- Written and read by raw SQL only; the Prisma model is `@no-type`. Additive and idempotent; safe
-- to re-run. Bounded by lock_timeout (the foreign key locks `app_blocks`); re-run the file on a
-- timeout.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "app_storage_stamp_backfill_runs" (
    "app_block_id" TEXT NOT NULL,
    "collection" TEXT NOT NULL,
    -- The skip window the run decided with (STAMP_BACKFILL_WINDOW_MINUTES): a document written this
    -- close before an approval is left unstamped.
    "window_minutes" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    -- Where the run stopped: the last { scopeUid, key } it read. NULL before the first page.
    "cursor" JSONB,
    -- Unstamped documents read.
    "scanned" INTEGER NOT NULL DEFAULT 0,
    -- Documents stamped.
    "stamped" INTEGER NOT NULL DEFAULT 0,
    -- Documents left unstamped by the rule (see failures).
    "skipped" INTEGER NOT NULL DEFAULT 0,
    -- Documents written or stamped by someone else between the page read and the stamp.
    "raced" INTEGER NOT NULL DEFAULT 0,
    -- A sample of the skipped documents: [{ scopeUid, key, code }].
    "failures" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "last_error" TEXT,
    -- Consecutive failed attempts; at STORAGE_RUN_MAX_ATTEMPTS the run is 'failed'.
    "attempts" INTEGER NOT NULL DEFAULT 0,
    -- The claim the current runner holds; a save under any other token is refused.
    "claim_token" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(6),
    "heartbeat_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "app_storage_stamp_backfill_runs_pkey" PRIMARY KEY ("app_block_id", "collection"),
    CONSTRAINT "app_storage_stamp_backfill_runs_status_check"
      CHECK ("status" IN ('pending', 'running', 'completed', 'completed_with_skips', 'failed')),
    CONSTRAINT "app_storage_stamp_backfill_runs_app_block_fkey"
      FOREIGN KEY ("app_block_id") REFERENCES "app_blocks"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- The job's read: the open runs, least recently touched first. Idempotent.
CREATE INDEX IF NOT EXISTS "app_storage_stamp_backfill_runs_open_idx"
  ON "app_storage_stamp_backfill_runs"("heartbeat_at" NULLS FIRST)
  WHERE "status" IN ('pending', 'running');
