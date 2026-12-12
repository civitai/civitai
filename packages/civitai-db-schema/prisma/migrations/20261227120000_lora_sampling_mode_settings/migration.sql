-- A LoRA version names the sampling mode it switches its checkpoint to in `samplingMode`, with its
-- own band in `sampling` (src/shared/utils/lora-sampling-mode.ts). Where a version has no
-- `samplingMode`, this sets it from the retired `accelerator` key (even null), else to turbo for a
-- turbo block, and copies the block into `sampling` where there is none. `accelerator` is removed
-- everywhere. The turbo block stays, so a release that reads only it still sees every turbo LoRA,
-- and the previous release's models index reads `samplingMode` first. Safe to re-run: a version
-- that already has a `samplingMode` key, even null, keeps it.
UPDATE "ModelVersion"
SET settings = CASE
    WHEN settings ? 'samplingMode' THEN settings
    ELSE settings
      || jsonb_build_object(
        'samplingMode',
        CASE WHEN settings ? 'accelerator' THEN settings->'accelerator' ELSE '"turbo"'::jsonb END
      )
      || CASE
        WHEN jsonb_typeof(settings->'turbo') = 'object' AND NOT settings ? 'sampling'
          THEN jsonb_build_object('sampling', settings->'turbo')
        ELSE '{}'::jsonb
      END
  END - 'accelerator'
WHERE (NOT settings ? 'samplingMode' AND jsonb_typeof(settings->'turbo') = 'object')
  OR settings ? 'accelerator';
