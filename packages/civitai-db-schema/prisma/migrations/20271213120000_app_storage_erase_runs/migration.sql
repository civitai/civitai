-- App Blocks: App Storage ERASE runs — one row per (approved publish request, collection) whose
-- migration plan carries an `erase` op. Once the retention period after the approve has passed
-- (APP_STORAGE_ERASE_RETENTION_DAYS), the run deletes the erased fields from the collection's
-- production documents still stored as they were written before it.
--
-- NOT AUTO-APPLIED: a human runs this file by hand (see CLAUDE.md -> Database) against the MAIN
-- database (the one `app_block_publish_requests` lives in, like
-- `20261221120000_app_storage_migration_runs`), dev first, then production. Order relative to the
-- code is free: until the table exists, approve refuses a version that erases, every other
-- approve proceeds as before, and the `run-storage-erasures` job finds nothing to do.
--
-- Written and read by raw SQL only (`storage-erase-run.service.ts`); the Prisma model is
-- `@no-type`. Additive and idempotent; safe to re-run. Bounded by lock_timeout (the foreign keys
-- lock the two referenced tables); re-run the file on a timeout.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "app_storage_erase_runs" (
    "publish_request_id" TEXT NOT NULL,
    "collection" TEXT NOT NULL,
    "app_block_id" TEXT NOT NULL,
    -- The erased fields: a JSON array of JSON Pointers into a document's data.
    "paths" JSONB NOT NULL,
    -- When the purge may start: the approve plus the retention period
    -- (APP_STORAGE_ERASE_RETENTION_DAYS, block-storage.constants.ts).
    "due_at" TIMESTAMPTZ(6) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    -- Where the run stopped: the last { scopeUid, key } it read. NULL before the first page.
    "cursor" JSONB,
    "scanned" INTEGER NOT NULL DEFAULT 0,
    -- Documents an erased field was deleted from.
    "erased" INTEGER NOT NULL DEFAULT 0,
    -- Documents the transform left alone: no erased field, written at or after the erasing version, or skipped (see skipped).
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    -- Documents holding an erased field the run could not place, so did not delete: see failures.
    "skipped" INTEGER NOT NULL DEFAULT 0,
    -- Documents whose rewrite was refused (size cap, index value, quota).
    "failed" INTEGER NOT NULL DEFAULT 0,
    -- A sample of the skipped and failed documents: [{ scopeUid, key, code }].
    "failures" JSONB NOT NULL DEFAULT '[]'::jsonb,
    "last_error" TEXT,
    -- Consecutive failed attempts; at STORAGE_ERASE_MAX_ATTEMPTS (storage-erase-run.service.ts)
    -- the run is 'failed' and no longer picked.
    "attempts" INTEGER NOT NULL DEFAULT 0,
    -- The claim the current runner holds; a save under any other token is refused.
    "claim_token" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(6),
    "heartbeat_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "app_storage_erase_runs_pkey" PRIMARY KEY ("publish_request_id", "collection"),
    CONSTRAINT "app_storage_erase_runs_status_check"
      CHECK ("status" IN ('pending', 'running', 'completed', 'completed_with_failures', 'failed', 'superseded')),
    CONSTRAINT "app_storage_erase_runs_publish_request_fkey"
      FOREIGN KEY ("publish_request_id") REFERENCES "app_block_publish_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "app_storage_erase_runs_app_block_fkey"
      FOREIGN KEY ("app_block_id") REFERENCES "app_blocks"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- The job's read: the open runs that are due, least recently touched first. Idempotent.
CREATE INDEX IF NOT EXISTS "app_storage_erase_runs_due_idx"
  ON "app_storage_erase_runs"("due_at", "heartbeat_at" NULLS FIRST)
  WHERE "status" IN ('pending', 'running');

-- The app_blocks FK's cascade.
CREATE INDEX IF NOT EXISTS "app_storage_erase_runs_app_block_idx"
  ON "app_storage_erase_runs"("app_block_id");
