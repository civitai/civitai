import { defineGraph } from 'form-graph';
import { animaControlNetPreprocessors } from '~/shared/constants/controlnets.constants';
import { checkpointDef } from '../checkpoint';
import { SDXL_FULL_AR_2MP, SEED, comfySamplerAliases, controlNetsDef, selectDef } from '../defs';
import { samplingModeResources, samplingModeSlider } from '../sampling-mode';
import { familyScope, modelIdOf, textBlock, type FamilyExt } from '../shared';

/**
 * Anima (base + turbo). Comfy engine —
 * sampler/scheduler use comfy names. Negative prompt supported; controlNets on
 * txt2img behind the `animaControlnet` kill-switch (fail-open).
 */

export const animaVersionIds = {
  anima: 2945208,
  turbo: 3108589,
} as const;

type AnimaVariant = 'base' | 'turbo';

/**
 * Only turbo is mapped; every other Anima version (incl. custom checkpoints)
 * keeps the standard cfgScale/steps defaults.
 */
const versionIdToVariant = new Map<number, AnimaVariant>([[animaVersionIds.turbo, 'turbo']]);

// dpmpp_2s_ancestral is incompatible with all available schedules;
// karras/exponential schedules are incompatible with most of these samplers.
const animaSamplers = ['er_sde', 'euler', 'euler_ancestral', 'heun', 'dpm_2', 'dpmpp_2m'];

const animaSamplerPresets = [
  { label: 'Fast', value: 'euler' },
  { label: 'Quality', value: 'dpmpp_2m' },
];

const animaSchedules = ['simple', 'sgm_uniform'];

type AnimaModeExt = FamilyExt & { model?: unknown };

const variantOf = (ext: AnimaModeExt): AnimaVariant => {
  const id = modelIdOf(ext.model);
  return (id != null ? versionIdToVariant.get(id) : undefined) ?? 'base';
};

const sliders = {
  base: {
    cfgScale: { min: 1, max: 20, default: 7, step: 0.5 },
    steps: { min: 8, max: 50, default: 25 },
  },
  turbo: {
    cfgScale: { min: 1, max: 2, step: 0.1, default: 1 },
    steps: { min: 1, max: 15, default: 8 },
  },
};

/** The checkpoint variant's slider; a Turbo LoRA on the base checkpoint takes Anima Turbo's band. */
const animaSlider =
  (key: 'cfgScale' | 'steps') =>
  (ctx: Parameters<ReturnType<typeof samplingModeSlider>>[0] & { _ext: AnimaModeExt }) =>
    samplingModeSlider(sliders[variantOf(ctx._ext)][key], key)(ctx);

/** Pulled in with `.use()`: fields declared on the family graph itself don't see the chosen checkpoint as `_ext.model`. */
const resourceBlock = defineGraph<AnimaModeExt>()
  .field('resources', samplingModeResources)
  .field('cfgScale', animaSlider('cfgScale'))
  .field('steps', animaSlider('steps'));

export const anima = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      defaultModelId: animaVersionIds.anima,
    })
  )
  .use(resourceBlock)
  .field('seed', SEED)
  .field('aspectRatio', SDXL_FULL_AR_2MP)
  .field(
    'sampler',
    selectDef({
      options: animaSamplers,
      default: 'euler_ancestral',
      presets: animaSamplerPresets,
      aliases: comfySamplerAliases,
    })
  )
  .field('scheduler', selectDef({ options: animaSchedules, default: 'simple' }))
  .field('controlNets', ({ _ext }) =>
    _ext.workflow === 'txt2img' && _ext.flags?.animaControlnet !== false
      ? controlNetsDef({ preprocessors: animaControlNetPreprocessors, limit: 1 })
      : null
  )
  .use(textBlock);
