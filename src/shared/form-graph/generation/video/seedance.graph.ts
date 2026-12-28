import { defineGraph } from 'form-graph';
import {
  getAspectRatioOptions,
  type GenerationAspectRatio,
} from '~/shared/constants/generation.constants';
import { isWorkflowOrVariant } from '~/shared/generation/config/workflows';
import { checkpointDef } from '../checkpoint';
import {
  SEED,
  aspectRatioDef,
  boolDef,
  enumDef,
  imagesDef,
  workflowScoped,
  sliderDef,
} from '../defs';
import { familyScope, makeTextBlock, perModelScope, type FamilyExt } from '../shared';

/**
 * Seedance (ByteDance). No resources, no
 * negative prompt; resolution and duration ceilings depend on the model
 * version. The selection IS the backend — no emit needed.
 */

export const seedanceVersionIds = {
  v2: 2864671,
  'v2-fast': 2868300,
  'v2-mini': 3069790,
  'v2.5': 3207504,
  'v2.5-flash': 3480344,
  'v2.6': 3523235,
} as const;

const seedanceVersionOptions = [
  { label: 'v2', value: seedanceVersionIds.v2 },
  { label: 'v2 fast', value: seedanceVersionIds['v2-fast'] },
  { label: 'v2 mini', value: seedanceVersionIds['v2-mini'] },
  { label: 'v2.5', value: seedanceVersionIds['v2.5'] },
  { label: 'v2.5 flash', value: seedanceVersionIds['v2.5-flash'] },
  { label: 'v2.6', value: seedanceVersionIds['v2.6'] },
];

const thirtySecondVersionIds: number[] = [
  seedanceVersionIds['v2.5'],
  seedanceVersionIds['v2.5-flash'],
  seedanceVersionIds['v2.6'],
];

const seedanceAspectRatioList: GenerationAspectRatio[] = [
  '21:9',
  '16:9',
  '4:3',
  '1:1',
  '3:4',
  '9:16',
];

const seedanceResolutions = [
  { label: '480p', value: '480p' },
  { label: '720p', value: '720p' },
];

const seedanceResolutionsV2 = [...seedanceResolutions, { label: '1080p', value: '1080p' }];

const seedanceResolutionsV26 = [
  { label: '720p', value: '720p' },
  { label: '1080p', value: '1080p' },
  { label: '4K', value: '4k' },
];

function seedanceResolutionsFor(modelId: number | undefined) {
  if (modelId === seedanceVersionIds.v2) return seedanceResolutionsV2;
  if (modelId === seedanceVersionIds['v2.6']) return seedanceResolutionsV26;
  return seedanceResolutions;
}

export const seedance = defineGraph<FamilyExt>({ scope: familyScope })
  .field(
    'images',
    workflowScoped(({ _ext }) => {
      // ref2vid before the img2vid check below, which treats it as a variant
      // and would cap it at one
      if (_ext.workflow === 'img2vid:ref2vid')
        return imagesDef({ max: 9, warnOnMissingAiMetadata: true });
      return isWorkflowOrVariant(_ext.workflow, 'img2vid') ? imagesDef({ max: 1 }) : null;
    })
  )
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: seedanceVersionOptions },
      defaultModelId: seedanceVersionIds['v2-mini'],
    })
  )
  // per-model memory: a 1080p or 4K pick must not ride onto versions whose
  // option set lacks it (trusted values skip the input remap and fail validate)
  .field('resolution', ({ model }) => ({
    ...enumDef({ options: seedanceResolutionsFor(model?.id), default: '720p' }),
    scope: perModelScope({ model }),
  }))
  // aspect-ratio dimensions scale with the selected resolution
  .field('aspectRatio', ({ resolution }) =>
    aspectRatioDef({
      options: getAspectRatioOptions(
        resolution === '4k' ? '2160p' : resolution,
        seedanceAspectRatioList
      ),
      default: '16:9',
    })
  )
  .field('duration', ({ model }) => ({
    ...sliderDef({
      min: 4,
      max: model && thirtySecondVersionIds.includes(model.id) ? 30 : 15,
      default: 5,
    }),
    scope: perModelScope({ model }),
  }))
  .field('generateAudio', boolDef(false))
  .field('seed', SEED)
  .use(makeTextBlock({ negativePrompt: false }));
