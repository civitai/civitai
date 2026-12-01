-- Tree Farm: one row per generated tree, from generation to shipped (`events/tree-farm`).
--
-- NOT AUTO-APPLIED: run by hand, dev first, then production. Apply AFTER the code is deployed with
-- the `treeFarm2026Line` switch off; nothing reads the table until that switch is on. Additive and
-- idempotent; safe to re-run.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "EventTree" (
    "id" SERIAL PRIMARY KEY,
    "event" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "recipe" TEXT NOT NULL,
    -- The North Pole time band its sky was generated for (dawn, day, dusk, night).
    "band" TEXT,
    "workflowId" TEXT,
    "postId" INTEGER,
    "imageId" INTEGER,
    "slot" INTEGER,
    "failReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readyAt" TIMESTAMP(3),
    "stagedAt" TIMESTAMP(3),
    "fullAt" TIMESTAMP(3),
    "shippedAt" TIMESTAMP(3),
    -- Every ship side effect finished (in Fresh Trees, published, after-publish ran).
    "shipDoneAt" TIMESTAMP(3),
    CONSTRAINT "EventTree_status_check"
      CHECK ("status" IN ('generating', 'ready', 'line', 'full', 'shipped', 'failed')),
    CONSTRAINT "EventTree_slot_check" CHECK ("slot" IS NULL OR "slot" BETWEEN 0 AND 2),
    -- A slot is held only on the line.
    CONSTRAINT "EventTree_slot_status_check"
      CHECK (("slot" IS NOT NULL) = ("status" IN ('line', 'full')))
);

-- For a database that has the table from an earlier draft of this file.
ALTER TABLE "EventTree" ADD COLUMN IF NOT EXISTS "shipDoneAt" TIMESTAMP(3);

CREATE UNIQUE INDEX IF NOT EXISTS "EventTree_imageId_key" ON "EventTree"("imageId");
CREATE INDEX IF NOT EXISTS "EventTree_event_status_idx" ON "EventTree"("event", "status");
-- Two trees can never hold one slot.
CREATE UNIQUE INDEX IF NOT EXISTS "EventTree_event_slot_live_key"
  ON "EventTree"("event", "slot") WHERE "status" IN ('line', 'full');
