import { branch, defineGraph } from 'form-graph';
import { checkpointDef } from '../checkpoint';
import { img2imgImages, SDXL_FULL_AR, SEED } from '../defs';
import {
  familyResourcesCapped,
  familyScope,
  makeTextBlock,
  perModelSlider,
  type FamilyExt,
} from '../shared';

/**
 * Flux.3 Klein (distilled / Base). Both base models share this graph; the mode
 * derives from the base model. The distilled model runs at fixed steps with no
 * guidance, so it exposes neither; Base exposes both. It runs only on fal.
 */

export type Flux3KleinMode = 'distilled' | 'base';

const flux3KleinVersionIds = { distilled: 3407486, base: 3407485 } as const;

const flux3KleinModeVersionOptions = [
  { label: 'Klein', value: flux3KleinVersionIds.distilled },
  { label: 'Klein Base', value: flux3KleinVersionIds.base },
];

export const flux3KleinModeOf = (baseModel: string): Flux3KleinMode =>
  baseModel === 'Flux.3 Klein-base' ? 'base' : 'distilled';

/** fal's per-request caps. The LoRA cap covers Flux.3 Klein and Flux.2 Klein 9B; the quantity cap covers Flux.3 Klein only. */
export const KLEIN_FAL_MAX_LORAS = 3;
export const FLUX3_KLEIN_MAX_QUANTITY = 4;

const kleinResources = familyResourcesCapped(KLEIN_FAL_MAX_LORAS);

const distilled = defineGraph<FamilyExt>()
  .field('resources', kleinResources)
  .field('aspectRatio', SDXL_FULL_AR)
  .field('seed', SEED);

const base = defineGraph<FamilyExt>()
  .field('resources', kleinResources)
  .field('aspectRatio', SDXL_FULL_AR)
  .field('cfgScale', perModelSlider({ min: 0, max: 20, step: 0.5, default: 3.5 }))
  .field('steps', perModelSlider({ min: 4, max: 50, default: 50 }))
  .field('seed', SEED);

/** Tagged: the picked key is stamped into state as `flux3KleinMode`. */
const modes = branch('flux3KleinMode', (ext: FamilyExt) => flux3KleinModeOf(ext.baseModel), {
  distilled,
  base,
});

export const flux3Klein = defineGraph<FamilyExt>({ scope: familyScope })
  .field('images', img2imgImages({ max: 10 }))
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      versions: { options: flux3KleinModeVersionOptions },
    })
  )
  .use(modes)
  .use(
    makeTextBlock({
      // without guidance a negative prompt has no effect
      negativePrompt: (ext) => flux3KleinModeOf(ext.baseModel) === 'base',
      negativePromptRegistersTarget: false,
    })
  );

export { flux3KleinVersionIds };

export const isFlux3KleinVersion = (versionId: number | undefined) =>
  versionId === flux3KleinVersionIds.distilled || versionId === flux3KleinVersionIds.base;
