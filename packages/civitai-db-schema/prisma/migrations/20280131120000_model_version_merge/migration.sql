-- Merge Versions lineage: which version each merged-away version now counts toward, so the
-- metrics jobs can fold the source's ClickHouse history into the target.
-- MANUAL APPLY, per writable environment, BEFORE the code that writes and reads it deploys.
CREATE TABLE IF NOT EXISTS "ModelVersionMerge" (
    "sourceVersionId" INTEGER NOT NULL,
    "targetVersionId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ModelVersionMerge_pkey" PRIMARY KEY ("sourceVersionId")
);

CREATE INDEX IF NOT EXISTS "ModelVersionMerge_targetVersionId_idx" ON "ModelVersionMerge"("targetVersionId");

ALTER TABLE "ModelVersionMerge" ADD CONSTRAINT "ModelVersionMerge_targetVersionId_fkey" FOREIGN KEY ("targetVersionId") REFERENCES "ModelVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
