import { branch, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { img2imgImages, SDXL_FULL_AR, SEED, selectDef, sliderDef } from '../defs';
import { familyResources, familyScope, makeTextBlock, type FamilyExt } from '../shared';

/**
 * Flux.2 Klein (9B / 9B Base / 4B / 4B Base). These base models share this graph;
 * the mode derives from the base model. Distilled variants (9B/4B) hide
 * cfg/sampler/scheduler; Base variants expose the full sd.cpp controls.
 * Negative prompt is supported everywhere.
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
const modes = branch('flux2KleinMode', (ext: FamilyExt) => modeByBaseModel[ext.baseModel] ?? '9b', {
  '9b': distilled,
  '4b': distilled,
  '9b-base': base,
  '4b-base': base,
});

export const flux2Klein = defineGraph<FamilyExt>({ scope: familyScope })
  .field('images', img2imgImages({ max: 7 }))
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: flux2KleinModeVersionOptions },
    })
  )
  .use(modes)
  .use(makeTextBlock({ negativePromptRegistersTarget: false }));

export { flux2KleinModeVersionOptions, flux2KleinVersionIds };
