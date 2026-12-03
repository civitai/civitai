-- What a model file's header says (precision, per-dtype bytes, tensor count, VRAM estimate), written
-- by the fill-model-file-tensor-summary job; NULL means not read yet. Apply before the deploy; the
-- job's queue index is the next migration.
SET lock_timeout = '5s';
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "tensorSummary" JSONB;
