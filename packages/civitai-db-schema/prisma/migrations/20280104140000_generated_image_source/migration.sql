-- Generator queue "Posted" badge: which generator output each posted image came from.
--
-- MANUAL APPLY: a human applies this per environment BEFORE the code that writes the table ships.
-- Additive: one new table, no change to "Image". The foreign key briefly locks "Image"; the lock
-- timeout makes a busy table fail fast so the statement can be retried. Idempotent.
SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS "GeneratedImageSource" (
  "imageId"    INTEGER NOT NULL,
  "workflowId" TEXT NOT NULL,
  "blobId"     TEXT NOT NULL,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "GeneratedImageSource_pkey" PRIMARY KEY ("imageId")
);

CREATE INDEX IF NOT EXISTS "GeneratedImageSource_blobId_idx" ON "GeneratedImageSource"("blobId");
CREATE INDEX IF NOT EXISTS "GeneratedImageSource_createdAt_idx" ON "GeneratedImageSource"("createdAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'GeneratedImageSource_imageId_fkey') THEN
    ALTER TABLE "GeneratedImageSource" ADD CONSTRAINT "GeneratedImageSource_imageId_fkey"
      FOREIGN KEY ("imageId") REFERENCES "Image"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
