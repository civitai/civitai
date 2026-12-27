import { branch, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { img2imgImages, SDXL_FULL_AR, SEED, selectDef, sliderDef } from '../defs';
import {
  familyResources,
  familyResourcesCapped,
  familyScope,
  makeTextBlock,
  type FamilyExt,
} from '../shared';
import { KLEIN_FAL_MAX_LORAS } from './flux3-klein.graph';

/**
 * Flux.2 Klein (9B / 9B Base / 4B / 4B Base). These base models share this graph;
 * the mode derives from the base model. 4B runs on our own sd.cpp workers. 9B runs
 * only on fal (its license bars our hardware), which caps images and LoRAs and takes
 * no sampler or scheduler.
 */

export type Flux2KleinMode = '9b' | '9b-base' | '4b' | '4b-base';

const flux2KleinVersionIds = {
  '9b': 2612554,
  '9b-base': 2612548,
  '4b': 2612557,
  '4b-base': 2612552,
} as const;

const flux2KleinModeVersionOptions = [
  { label: '9B', value: flux2KleinVersionIds['9b'] },
  { label: '9B Base', value: flux2KleinVersionIds['9b-base'] },
  { label: '4B', value: flux2KleinVersionIds['4b'] },
  { label: '4B Base', value: flux2KleinVersionIds['4b-base'] },
];

/** sd.cpp sampler/scheduler options. */
const flux2KleinSamplers = [
  'euler',
  'heun',
  'dpm++2s_a',
  'dpm++2m',
  'dpm++2mv2',
  'ipndm',
  'ipndm_v',
  'lcm',
];
const flux2KleinSchedules = ['simple', 'discrete', 'karras', 'exponential'];

const modeByBaseModel: Record<string, Flux2KleinMode> = {
  'Flux.2 Klein 9B': '9b',
  'Flux.2 Klein 9B-base': '9b-base',
  'Flux.2 Klein 4B': '4b',
  'Flux.2 Klein 4B-base': '4b-base',
};

export function flux2KleinModeOf(baseModel: string): Flux2KleinMode {
  const mode = modeByBaseModel[baseModel];
  if (!mode) throw new Error(`Unknown Flux.2 Klein base model: ${baseModel}`);
  return mode;
}

const isNineB = (baseModel: string) => flux2KleinModeOf(baseModel).startsWith('9b');

const nineBResources = familyResourcesCapped(KLEIN_FAL_MAX_LORAS);

const nineB = defineGraph<FamilyExt>()
  .field('resources', nineBResources)
  .field('aspectRatio', SDXL_FULL_AR)
  .field('steps', { ...sliderDef({ min: 4, max: 8, default: 8 }), scope: '9b' })
  .field('seed', SEED);

const nineBBase = defineGraph<FamilyExt>()
  .field('resources', nineBResources)
  .field('aspectRatio', SDXL_FULL_AR)
  .field('cfgScale', sliderDef({ min: 2, max: 20, default: 7, step: 0.5 }))
  .field('steps', { ...sliderDef({ min: 20, max: 50, default: 30 }), scope: 'base' })
  .field('seed', SEED);

const distilled = defineGraph<FamilyExt>()
  .field('resources', familyResources)
  .field('aspectRatio', SDXL_FULL_AR)
  // scoped per arm: base's 20-50 range shares the family bucket and its
  // values fail distilled's max(12) at validate
  .field('steps', { ...sliderDef({ min: 4, max: 12, default: 8 }), scope: 'distilled' })
  .field('seed', SEED);

const base = defineGraph<FamilyExt>()
  .field('resources', familyResources)
  .field('aspectRatio', SDXL_FULL_AR)
  .field('sampler', selectDef({ options: flux2KleinSamplers, default: 'euler' }))
  .field('scheduler', selectDef({ options: flux2KleinSchedules, default: 'simple' }))
  .field('cfgScale', sliderDef({ min: 2, max: 20, default: 7, step: 0.5 }))
  .field('steps', { ...sliderDef({ min: 20, max: 50, default: 30 }), scope: 'base' })
  .field('seed', SEED);

/** Tagged: the picked key is stamped into state as `flux2KleinMode`. */
const modes = branch('flux2KleinMode', (ext: FamilyExt) => flux2KleinModeOf(ext.baseModel), {
  '9b': nineB,
  '4b': distilled,
  '9b-base': nineBBase,
  '4b-base': base,
});

export const flux2Klein = defineGraph<FamilyExt>({ scope: familyScope })
  .field('images', (bag: { _ext: FamilyExt }) =>
    img2imgImages({ max: isNineB(bag._ext.baseModel) ? 4 : 7 })(bag)
  )
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: flux2KleinModeVersionOptions },
    })
  )
  .use(modes)
  .use(
    makeTextBlock({
      negativePrompt: (ext) => flux2KleinModeOf(ext.baseModel) !== '9b',
      negativePromptRegistersTarget: false,
    })
  );

export { flux2KleinModeVersionOptions, flux2KleinVersionIds };
