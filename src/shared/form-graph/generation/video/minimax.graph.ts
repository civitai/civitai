import { branch, defineGraph } from 'form-graph';
import { isWorkflowOrVariant } from '~/shared/generation/config/workflows';
import {
  getAspectRatioOptions,
  type GenerationAspectRatio,
} from '~/shared/constants/generation.constants';
import { checkpointDef } from '../checkpoint';
import {
  SEED,
  aspectRatioDef,
  boolDef,
  controlVideoDef,
  enumDef,
  imagesDef,
  sliderDef,
  workflowScoped,
} from '../defs';
import { minimaxH3ControlNetPreprocessors } from '~/shared/constants/controlnets.constants';
import {
  familyResources,
  familyScope,
  makeTextBlock,
  modelIdOf,
  perModelScope,
  versionModeOf,
  type FamilyExt,
} from '../shared';

/**
 * MiniMax H3. Four builds behind one version picker: MiniMax's API build
 * (Standard, Highspeed or Lite tiers), the comfy build (LoRAs, seed, a turbo toggle that
 * pins steps at 4; also runs custom H3 checkpoints), H3 Max through FAL (Max or Max Turbo, resolution, seed) and
 * HeyGen Video 1 (resolution, seed; first frame only). Prompt is required even
 * with images (H3 rejects text-less requests). No negative prompt.
 */

export const minimaxVersionIds = {
  'v1.0': 3183239,
  comfy: 3216500,
  max: 3388469,
  heygen: 3388470,
} as const;

export type MinimaxVariant = 'api' | 'comfy' | 'max' | 'heygen';

const minimaxAspectRatioList: GenerationAspectRatio[] = ['16:9', '4:3', '1:1', '3:4', '9:16'];

const minimaxAspectRatios = getAspectRatioOptions('2K', minimaxAspectRatioList);

const COMFY_DIMENSION_MULTIPLE = 32;
const snapDown = (n: number) =>
  Math.max(
    COMFY_DIMENSION_MULTIPLE,
    Math.floor(n / COMFY_DIMENSION_MULTIPLE) * COMFY_DIMENSION_MULTIPLE
  );

export const minimaxComfyAspectRatios = getAspectRatioOptions('720p', minimaxAspectRatioList).map(
  (option) => ({ ...option, width: snapDown(option.width), height: snapDown(option.height) })
);

export const MINIMAX_DEFAULT_ASPECT_RATIO = '16:9';

const MAX_REFERENCE_IMAGES = 9;

const minimaxMaxResolutions = [
  { label: '480p', value: '480P' },
  { label: '768p', value: '768P' },
  { label: '1080p', value: '1080P' },
] as const;

const heygenResolutions = [
  { label: '480p', value: '480p' },
  { label: '768p', value: '768p' },
  { label: '2K', value: '2K' },
] as const;

/**
 * One lookup for the graph AND the handler — the lanes cannot drift. Any other
 * version is a custom H3 checkpoint, which runs on the comfy build.
 */
export const minimaxVariantOf = versionModeOf(
  {
    api: minimaxVersionIds['v1.0'],
    max: minimaxVersionIds.max,
    heygen: minimaxVersionIds.heygen,
  } as Record<MinimaxVariant, number>,
  'comfy'
);

/** The orchestrator's lower duration bound per build; all four cap at 15. */
const minimaxDurationMin: Record<MinimaxVariant, number> = {
  api: 5,
  comfy: 4,
  max: 4,
  heygen: 5,
};

const minimaxApiModels = [
  { label: 'Standard', value: 'standard' },
  { label: 'Highspeed', value: 'highspeed' },
  { label: 'Lite', value: 'lite' },
] as const;

export type MinimaxApiModel = (typeof minimaxApiModels)[number]['value'];

/** The orchestrator rejects any other model/resolution pair. */
const minimaxApiResolutions: Record<MinimaxApiModel, { label: string; value: string }[]> = {
  standard: [
    { label: '768p', value: '768P' },
    { label: '2K', value: '2K' },
  ],
  highspeed: [{ label: '768p', value: '768P' }],
  lite: [
    { label: '480p', value: '480P' },
    { label: '768p', value: '768P' },
  ],
};

const api = defineGraph<FamilyExt>()
  .field('mode', {
    ...enumDef({ options: minimaxApiModels, default: 'standard' }),
    meta: {
      options: minimaxApiModels,
      info: 'Highspeed and Lite generate faster and cost less. Standard has the highest quality and is the only one offering 2K.',
    },
  })
  .field('resolution', ({ mode }) => ({
    ...enumDef({
      options: minimaxApiResolutions[mode],
      default: mode === 'standard' ? '2K' : '768P',
    }),
    scope: `api-${mode}`,
  }));

const max = defineGraph<FamilyExt>()
  .field('seed', SEED)
  // scoped so the comfy build's turbo LoRA choice doesn't carry into Max Turbo
  .field('turbo', { ...boolDef(false), scope: 'max' })
  .field('resolution', enumDef({ options: minimaxMaxResolutions, default: '768P' }));

const heygen = defineGraph<FamilyExt>()
  .field('seed', SEED)
  .field('resolution', enumDef({ options: heygenResolutions, default: '768p' }));

const comfy = defineGraph<FamilyExt>()
  .field('resources', familyResources)
  .field('seed', SEED)
  .field('turbo', boolDef(false))
  // scoped per mode so turning turbo off restores the user's standard steps.
  // Turbo is pinned at 4: the turbo LoRA is step-distilled and the orchestrator
  // runs 4 steps whatever it is sent, so any other value lands wrong in the metadata
  .field('steps', ({ turbo }) => ({
    ...(turbo === true
      ? sliderDef({ min: 4, max: 4, default: 4 })
      : sliderDef({ min: 10, max: 60, default: 30 })),
    scope: turbo === true ? 'turbo' : 'standard',
  }))
  .field('controlVideo', ({ _ext }) =>
    _ext.workflow === 'txt2vid'
      ? controlVideoDef({ preprocessors: minimaxH3ControlNetPreprocessors })
      : null
  );

type MinimaxExt = FamilyExt & { model?: unknown };

/** Tagged: the picked key is stamped into state as `minimaxVariant`. */
const variants = branch('minimaxVariant', (ext: MinimaxExt) => minimaxVariantOf(ext.model), {
  api,
  comfy,
  max,
  heygen,
});

export const minimax = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: {
        options: [
          { label: 'Comfy', value: minimaxVersionIds.comfy },
          { label: 'Api', value: minimaxVersionIds['v1.0'] },
          { label: 'Max by Fal', value: minimaxVersionIds.max },
          { label: 'HeyGen', value: minimaxVersionIds.heygen },
        ],
      },
      defaultModelId: minimaxVersionIds.comfy,
    })
  )
  .field(
    'images',
    workflowScoped(({ model, _ext }) => {
      // isWorkflowOrVariant matches by the config's variantOf, so ref2vid is
      // NOT an img2vid variant here — it takes plain references, not slots
      if (isWorkflowOrVariant(_ext.workflow, 'img2vid')) {
        // HeyGen takes a first frame only
        if (modelIdOf(model) === minimaxVersionIds.heygen) {
          return imagesDef({
            slots: [{ label: 'First Frame', required: true }],
            warnOnMissingAiMetadata: true,
          });
        }
        return imagesDef({
          slots: [{ label: 'First Frame', required: true }, { label: 'Last Frame (optional)' }],
          warnOnMissingAiMetadata: true,
        });
      }
      if (_ext.workflow === 'img2vid:ref2vid') {
        return imagesDef({ max: MAX_REFERENCE_IMAGES, warnOnMissingAiMetadata: true });
      }
      return null;
    })
  )
  // frame workflows derive the ratio from the source image (H3's 'adaptive',
  // or the comfy build taking its dimensions from the frame)
  .field('aspectRatio', ({ model, _ext }) =>
    _ext.workflow === 'txt2vid' || _ext.workflow === 'img2vid:ref2vid'
      ? aspectRatioDef({
          options:
            minimaxVariantOf(model) === 'comfy' ? minimaxComfyAspectRatios : minimaxAspectRatios,
          default: MINIMAX_DEFAULT_ASPECT_RATIO,
        })
      : null
  )
  .field('duration', ({ model }) => ({
    ...sliderDef({ min: minimaxDurationMin[minimaxVariantOf(model)], max: 15, default: 6 }),
    scope: perModelScope({ model }),
  }))
  .use(variants)
  .use(makeTextBlock({ negativePrompt: false, promptAlwaysRequired: true }));

export { minimaxAspectRatios };
