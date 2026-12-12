-- quant_share: the shared-quants list for Quant Studio. One row per quantized copy a user shared on
-- a model version's page. A pointer to the orchestrator's file; nothing is copied to site storage.
--
-- NOT AUTO-APPLIED: a human runs this file by hand (see CLAUDE.md -> Database), dev first, then
-- production. Apply it before the code deploys: the daily quant-share-sweep job and the download
-- route's quantId branch read the table whether or not the quantStudio flag is on.
--
-- Creates one new, empty table and its indexes; alters no existing table and rewrites nothing.
-- Idempotent: IF NOT EXISTS throughout.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "QuantShare" (
  "id" SERIAL NOT NULL,
  "modelVersionId" INTEGER NOT NULL,
  "sourceFileId" INTEGER NOT NULL,
  "format" TEXT NOT NULL,
  "userId" INTEGER NOT NULL,
  "workflowId" TEXT NOT NULL,
  "blobKey" TEXT NOT NULL,
  "sizeKB" DOUBLE PRECISION NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'available',
  "expiresAt" TIMESTAMP(3),
  "checkedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removedAt" TIMESTAMP(3),
  "removedBy" INTEGER,
  CONSTRAINT "QuantShare_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "QuantShare_modelVersionId_fkey" FOREIGN KEY ("modelVersionId")
    REFERENCES "ModelVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "QuantShare_sourceFileId_fkey" FOREIGN KEY ("sourceFileId")
    REFERENCES "ModelFile"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "QuantShare_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "QuantShare_modelVersionId_status_idx"
  ON "QuantShare" ("modelVersionId", "status");

-- One live share per source file and format; a removed row frees the pair.
CREATE UNIQUE INDEX IF NOT EXISTS "QuantShare_sourceFileId_format_live_key"
  ON "QuantShare" ("sourceFileId", "format") WHERE "status" <> 'removed';

COMMIT;
