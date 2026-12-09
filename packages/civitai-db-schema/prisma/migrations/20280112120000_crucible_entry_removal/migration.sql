-- CrucibleEntryRemoval: one row per entry removed through the crucible check review queue. Removing
-- deletes the CrucibleEntry row, so moderators read this table on the crucible page instead.
-- Nothing writes it while the `crucible-check-review-queue` Flipt flag is off.

BEGIN;

CREATE TABLE IF NOT EXISTS "CrucibleEntryRemoval" (
    "id" SERIAL NOT NULL,
    "crucibleId" INTEGER NOT NULL,
    "entryId" INTEGER NOT NULL,
    "entrantId" INTEGER NOT NULL,
    "removerId" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "checkFlagged" BOOLEAN NOT NULL DEFAULT false,
    "check" TEXT,
    "reason" TEXT,
    "refundedAmount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CrucibleEntryRemoval_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "CrucibleEntryRemoval_crucibleId_idx" ON "CrucibleEntryRemoval"("crucibleId");

COMMIT;
