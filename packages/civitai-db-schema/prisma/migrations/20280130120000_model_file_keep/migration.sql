-- Model files marked to keep. Nothing reads this table yet; the code that honours it ships separately,
-- after this is applied in every writable environment. No foreign key to ModelFile, on purpose: the mark
-- must survive the row.
CREATE TABLE IF NOT EXISTS "ModelFileKeep" (
  "id"        SERIAL PRIMARY KEY,
  "fileId"    INTEGER NOT NULL,
  "url"       TEXT NOT NULL,
  "key"       TEXT NOT NULL,
  "addedBy"   INTEGER NOT NULL,
  "addedAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "removedBy" INTEGER,
  "removedAt" TIMESTAMP(3)
);

CREATE INDEX IF NOT EXISTS "ModelFileKeep_fileId_idx" ON "ModelFileKeep" ("fileId");
CREATE INDEX IF NOT EXISTS "ModelFileKeep_url_idx" ON "ModelFileKeep" ("url");
CREATE INDEX IF NOT EXISTS "ModelFileKeep_key_idx" ON "ModelFileKeep" ("key");
