-- What a model file's header says (precision, per-dtype bytes, tensor count, VRAM estimate), or why
-- it has none; NULL means not read yet. Apply before the deploy, then the retry index migration.
SET lock_timeout = '5s';
ALTER TABLE "ModelFile" ADD COLUMN IF NOT EXISTS "tensorSummary" JSONB;
