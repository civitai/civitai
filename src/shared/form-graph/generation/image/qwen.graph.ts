import { z } from 'zod';
import {
  QWEN21_TURBO_BASE_MODEL,
  qwen21AspectRatios,
  qwen21ResolutionOptions,
  qwen21VersionIds,
} from '~/shared/constants/qwen21.constants';
import { branch, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import {
  optionFallback,
  img2imgImages,
  SEED,
  aspectRatioDef,
  resourcesDef,
  sliderDef,
  transparentDef,
} from '../defs';
import {
  familyScope,
  familyResources,
  makeTextBlock,
  modelIdOf,
  perModelSlider,
  type FamilyExt,
} from '../shared';

/**
 * Qwen family (Qwen / Qwen2 / Qwen21 / Qwen3). Four
 * surfaces, one graph: Qwen is the comfy build (LoRAs, cfg/steps,
 * workflow-scoped version lists — a cross-workflow version hits the LOCK and
 * substitutes to the current workflow's default, probed); Qwen2 is the fal
 * build (negative prompt only); Qwen21 is the unified 7B Comfy build;
 * Qwen3 is the API line: v3.0 on DashScope, v3.5 on fal.
 */

export const qwenVersionIds = {
  txt2img_v2509: 2110043,
  txt2img_v2512: 2552908,
  img2img_v2509: 2133258,
  img2img_v2511: 2558804,
} as const;

const qwenTxt2ImgVersionOptions = [
  { label: 'v2509', value: qwenVersionIds.txt2img_v2509 },
  { label: 'v2512', value: qwenVersionIds.txt2img_v2512 },
];

const qwenImg2ImgVersionOptions = [
  { label: 'v2509', value: qwenVersionIds.img2img_v2509 },
  { label: 'v2511', value: qwenVersionIds.img2img_v2511 },
];

/** The `Qwen` surface only; `Qwen2` and `Qwen3` have their own lists. */
const qwenAspectRatios = [
  { label: '2:3', value: '2:3', width: 832, height: 1216 },
  { label: '1:1', value: '1:1', width: 1024, height: 1024 },
  { label: '3:2', value: '3:2', width: 1216, height: 832 },
];

const qwen2AspectRatios = [
  { label: '16:9', value: '16:9', width: 2048, height: 1152 },
  { label: '4:3', value: '4:3', width: 2048, height: 1536 },
  { label: '1:1', value: '1:1', width: 2048, height: 2048 },
  { label: '3:4', value: '3:4', width: 1536, height: 2048 },
  { label: '9:16', value: '9:16', width: 1152, height: 2048 },
];

const qwen3AspectRatios = [
  { label: '16:9', value: '16:9', width: 1664, height: 928 },
  { label: '3:2', value: '3:2', width: 1584, height: 1056 },
  { label: '4:3', value: '4:3', width: 1472, height: 1140 },
  { label: '1:1', value: '1:1', width: 1328, height: 1328 },
  { label: '3:4', value: '3:4', width: 1140, height: 1472 },
  { label: '2:3', value: '2:3', width: 1056, height: 1584 },
  { label: '9:16', value: '9:16', width: 928, height: 1664 },
];

export const qwen3VersionIds = {
  v3: 3207633,
  v35: 3540462,
} as const;

const qwen3VersionOptions = [
  { label: 'v3.0', value: qwen3VersionIds.v3 },
  { label: 'v3.5', value: qwen3VersionIds.v35 },
];

export const isQwen35 = (modelId: number | undefined) => modelId === qwen3VersionIds.v35;

/** fal bills 1K up to 2.25MP and 2K above; each list must stay on its side. */
const qwen35AspectRatios = { '1K': qwen3AspectRatios, '2K': qwen2AspectRatios };

const RESOLUTION = {
  input: z.enum(qwen21ResolutionOptions).optional(),
  output: z.enum(qwen21ResolutionOptions),
  default: '1K' as (typeof qwen21ResolutionOptions)[number],
  correct: optionFallback(
    qwen21ResolutionOptions,
    '1K' as (typeof qwen21ResolutionOptions)[number]
  ),
  meta: { options: qwen21ResolutionOptions.map((value) => ({ label: value, value })) },
};

const isEditWorkflow = (workflow: string) => workflow.startsWith('img2img:edit');

const qwen1 = defineGraph<FamilyExt>()
  .field('model', ({ _ext }) => {
    const isEdit = isEditWorkflow(_ext.workflow);
    return checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: isEdit ? qwenImg2ImgVersionOptions : qwenTxt2ImgVersionOptions },
      defaultModelId: isEdit ? qwenVersionIds.img2img_v2511 : qwenVersionIds.txt2img_v2512,
    });
  })
  .field('resources', ({ _ext }) =>
    resourcesDef({ baseModel: 'Qwen', limit: _ext.limits.maxResources, filterIncompatible: false })
  )
  .field('aspectRatio', aspectRatioDef({ options: qwenAspectRatios, default: '1:1' }))
  .field('cfgScale', sliderDef({ min: 2, max: 20, default: 3.5, step: 0.5 }))
  .field('steps', sliderDef({ min: 20, max: 50, default: 25 }));

const qwen2 = defineGraph<FamilyExt>()
  .field('model', ({ _ext }) =>
    checkpointDef({ baseModel: _ext.baseModel, workflow: _ext.workflow, ext: _ext })
  )
  .field('aspectRatio', aspectRatioDef({ options: qwen2AspectRatios, default: '1:1' }));

type Qwen21ModeExt = FamilyExt & { model?: unknown };

// An official version decides on its own, so a base model claim can't move it onto the other build.
function isQwen21Turbo(ext: Qwen21ModeExt): boolean {
  const id = modelIdOf(ext.model);
  if (id === qwen21VersionIds.turbo) return true;
  if (id === qwen21VersionIds.standard) return false;
  const claimed = (ext.model as { baseModel?: unknown } | undefined)?.baseModel ?? ext.baseModel;
  return claimed === QWEN21_TURBO_BASE_MODEL;
}

const qwen21Standard = defineGraph<Qwen21ModeExt>()
  .field('cfgScale', sliderDef({ min: 0, max: 30, default: 1, step: 0.5 }))
  .field('steps', sliderDef({ min: 1, max: 150, default: 25 }));

// No steps field: Turbo uses the checkpoint's fixed eight-step sigma schedule.
const qwen21Turbo = defineGraph<Qwen21ModeExt>().field(
  'cfgScale',
  perModelSlider({ min: 0, max: 2, default: 1, step: 0.1 })
);

const qwen21Modes = branch(
  'qwen21Mode',
  (ext: Qwen21ModeExt) => (isQwen21Turbo(ext) ? 'turbo' : 'standard'),
  { standard: qwen21Standard, turbo: qwen21Turbo }
);

const qwen21 = defineGraph<FamilyExt>()
  .field('model', ({ _ext }) =>
    checkpointDef({ baseModel: _ext.baseModel, workflow: _ext.workflow, ext: _ext })
  )
  .field('resources', familyResources)
  .field('resolution', RESOLUTION)
  .field('aspectRatio', ({ resolution, _ext }) =>
    _ext.workflow.startsWith('txt')
      ? aspectRatioDef({ options: qwen21AspectRatios[resolution], default: '1:1' })
      : null
  )
  .use(qwen21Modes);

const qwen3 = defineGraph<FamilyExt & { outputFormat?: string }>()
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: qwen3VersionOptions },
    })
  )
  .field('resolution', ({ model }) => (isQwen35(modelIdOf(model)) ? RESOLUTION : null))
  // Edits keep an explicit size too: fal's imageSize 'auto' bills every image at the 2K rate.
  .field('aspectRatio', ({ model, resolution }) =>
    aspectRatioDef({
      options:
        isQwen35(modelIdOf(model)) && resolution
          ? qwen35AspectRatios[resolution]
          : qwen3AspectRatios,
      default: '1:1',
      priorityOptions: ['16:9', '4:3', '1:1', '3:4', '9:16'],
    })
  )
  .field('transparent', (bag) => (isQwen35(modelIdOf(bag.model)) ? transparentDef(bag) : null))
  .field('enablePromptExpansion', {
    input: z.boolean().optional(),
    output: z.boolean(),
    default: true,
  });

/** Keyed on `surface` — the hub resolves it before this family mounts. */
const subFamilies = branch('surface', [
  [['Qwen'], qwen1],
  [['Qwen2'], qwen2],
  [['Qwen21'], qwen21],
  [['Qwen3'], qwen3],
] as const);

export const qwen = defineGraph<FamilyExt>({ scope: familyScope })
  .field('seed', SEED)
  .use(subFamilies)
  .field('images', (bag) =>
    img2imgImages({
      max: bag._ext.surface === 'Qwen21' || isQwen35(modelIdOf(bag.model)) ? 10 : 3,
    })(bag)
  )
  // negativePrompt exists in the Qwen2/Qwen21/Qwen3 (v3.0 only) subgraphs; its in-branch
  // snippet registration never fires
  .use(
    makeTextBlock({
      negativePrompt: (ext) =>
        ext.surface === 'Qwen2' ||
        ext.surface === 'Qwen21' ||
        (ext.surface === 'Qwen3' && !isQwen35(modelIdOf(ext.model))),
      negativePromptRegistersTarget: false,
    })
  );

export {
  qwenTxt2ImgVersionOptions,
  qwenImg2ImgVersionOptions,
  qwenAspectRatios,
  qwen2AspectRatios,
  qwen3AspectRatios,
};
