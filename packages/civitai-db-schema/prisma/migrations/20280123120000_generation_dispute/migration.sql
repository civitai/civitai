-- A user's dispute of a generation request's blocked outputs (one per request, ever), and the
-- moderators' ruling on it. New table only: nothing reads or writes it until the code that ships with
-- it, and the user-facing paths stay behind the generationBlockDisputes flag.
--
-- NOT AUTO-APPLIED: a human runs this file by hand, dev first, then production, BEFORE the main-app
-- release that carries the dispute code. Creates one table and its indexes; locks nothing existing.
CREATE TABLE "GenerationDispute" (
  "id" SERIAL NOT NULL,
  "userId" INTEGER NOT NULL,
  "workflowId" TEXT NOT NULL,
  "outputs" JSONB NOT NULL,
  "userNote" TEXT,
  "status" TEXT NOT NULL DEFAULT 'Pending',
  "resolvingById" INTEGER,
  "resolvingAt" TIMESTAMP(3),
  "resolvedById" INTEGER,
  "resolvedAt" TIMESTAMP(3),
  "resolvedReason" TEXT,
  "resolvedMessage" TEXT,
  "internalNote" TEXT,
  "refunded" JSONB,
  "refundNote" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GenerationDispute_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "GenerationDispute_status_check"
    CHECK ("status" IN ('Pending', 'Resolving', 'Upheld', 'Overturned', 'Expired')),
  CONSTRAINT "GenerationDispute_userNote_length" CHECK (char_length("userNote") <= 500)
);

CREATE UNIQUE INDEX "GenerationDispute_workflowId_key" ON "GenerationDispute"("workflowId");
CREATE INDEX "GenerationDispute_userId_createdAt_idx" ON "GenerationDispute"("userId", "createdAt");
CREATE INDEX "GenerationDispute_status_createdAt_idx" ON "GenerationDispute"("status", "createdAt");
