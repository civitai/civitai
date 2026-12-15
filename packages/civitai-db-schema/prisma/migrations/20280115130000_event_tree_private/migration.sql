-- Tree Farm private trees: a player plants (pays for) a tree and invites friends to fill it.
--
-- NOT AUTO-APPLIED: run by hand, dev first, then production, BEFORE the code that uses it merges.
-- Additive: new nullable or defaulted columns, two new statuses, a members table. The current code
-- never writes the new statuses, so the widened CHECK changes nothing it does. Idempotent.
-- Run it in ONE psql session: `lock_timeout` is a session setting.

SET lock_timeout = '5s';

-- One statement, so EventTree's exclusive lock is taken once and the constraint swap is atomic.
ALTER TABLE "EventTree"
  ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'line',
  -- The planting player; the post moves to them at ship.
  ADD COLUMN IF NOT EXISTS "sponsorId" INTEGER,
  ADD COLUMN IF NOT EXISTS "inviteCode" TEXT,
  -- The plant's charge key, so a retried plant finds the tree it already paid for.
  ADD COLUMN IF NOT EXISTS "plantKey" TEXT,
  ADD COLUMN IF NOT EXISTS "plantedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "refundedAt" TIMESTAMP(3),
  DROP CONSTRAINT IF EXISTS "EventTree_status_check",
  ADD CONSTRAINT "EventTree_status_check" CHECK ("status" IN (
    'generating', 'ready', 'line', 'full', 'private_open', 'private_full', 'shipped', 'failed'
  )),
  DROP CONSTRAINT IF EXISTS "EventTree_kind_check",
  ADD CONSTRAINT "EventTree_kind_check" CHECK ("kind" IN ('line', 'private')),
  -- A private tree has a sponsor and never holds a line slot; the private statuses are private trees only.
  DROP CONSTRAINT IF EXISTS "EventTree_private_check",
  ADD CONSTRAINT "EventTree_private_check" CHECK (
    ("kind" <> 'private' OR ("sponsorId" IS NOT NULL AND "slot" IS NULL))
    AND ("status" NOT IN ('private_open', 'private_full') OR "kind" = 'private')
  );

CREATE UNIQUE INDEX IF NOT EXISTS "EventTree_inviteCode_key" ON "EventTree"("inviteCode");
CREATE UNIQUE INDEX IF NOT EXISTS "EventTree_plantKey_key" ON "EventTree"("plantKey");
-- One active private tree per player.
CREATE UNIQUE INDEX IF NOT EXISTS "EventTree_sponsor_active_key"
  ON "EventTree"("sponsorId") WHERE "status" IN ('private_open', 'private_full');

CREATE TABLE IF NOT EXISTS "EventTreeMember" (
    "treeId" INTEGER NOT NULL,
    "userId" INTEGER NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "removedAt" TIMESTAMP(3),
    CONSTRAINT "EventTreeMember_pkey" PRIMARY KEY ("treeId", "userId"),
    CONSTRAINT "EventTreeMember_treeId_fkey" FOREIGN KEY ("treeId")
      REFERENCES "EventTree"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "EventTreeMember_userId_idx" ON "EventTreeMember"("userId");
