-- A LoRA version names the sampling mode it switches its checkpoint to in `samplingMode`, with its
-- own band in `sampling` (src/shared/utils/lora-sampling-mode.ts). This fills `samplingMode` from
-- the earlier `accelerator` key where there is one (even null), else from a turbo block, and copies
-- the turbo block into `sampling` where there is none. The `accelerator` key and the turbo block
-- stay, so a release that reads either still sees every turbo LoRA as before; the models index
-- already reads `samplingMode` first. Safe before or after the deploy and after a rollback, and
-- safe to re-run: a version that already has a `samplingMode` key, even null, is left alone.
UPDATE "ModelVersion"
SET settings = settings
  || jsonb_build_object(
    'samplingMode',
    CASE WHEN settings ? 'accelerator' THEN settings->'accelerator' ELSE '"turbo"'::jsonb END
  )
  || CASE
    WHEN jsonb_typeof(settings->'turbo') = 'object' AND NOT settings ? 'sampling'
      THEN jsonb_build_object('sampling', settings->'turbo')
    ELSE '{}'::jsonb
  END
WHERE NOT settings ? 'samplingMode'
  AND (settings ? 'accelerator' OR jsonb_typeof(settings->'turbo') = 'object');
