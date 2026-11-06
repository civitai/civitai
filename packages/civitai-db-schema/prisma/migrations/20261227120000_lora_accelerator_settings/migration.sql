-- A LoRA version's turbo block becomes `accelerator` + `sampling` (src/shared/utils/lora-accelerator.ts).
-- The block stays, so the previous release, which reads only `turbo`, still sees every turbo LoRA
-- as before. Safe before or after the deploy and after a rollback, and safe to re-run: a version
-- that already has an `accelerator` key, even null, is left alone.
UPDATE "ModelVersion"
SET settings = settings || jsonb_build_object('accelerator', 'turbo', 'sampling', settings->'turbo')
WHERE jsonb_typeof(settings->'turbo') = 'object'
  AND NOT settings ? 'accelerator';
