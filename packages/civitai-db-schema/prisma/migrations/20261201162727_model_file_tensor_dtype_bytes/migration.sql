-- Bytes of tensor data per dtype, read from the file's own header. Nullable, filled by a job.
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "tensorDtypeBytes" JSONB;
