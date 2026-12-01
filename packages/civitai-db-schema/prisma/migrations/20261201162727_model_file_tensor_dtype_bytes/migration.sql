-- Bytes of tensor data per dtype, read from the file's own header by the upload scan. Nullable.
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "tensorDtypeBytes" JSONB;
