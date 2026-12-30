import { defineGraph, rootScope } from 'form-graph';
import {
  DRAFT_WORKFLOW,
  getSdDraftMode,
  sd1AspectRatioBuckets,
  sd1CustomDimensionLimits,
  samplers,
} from '~/shared/constants/generation.constants';
import {
  sd1ControlNetPreprocessors,
  sdxlControlNetPreprocessors,
} from '~/shared/constants/controlnets.constants';
import { checkpointDef } from '../checkpoint';
import { getSurfaceKeyFor } from '@civitai/shared/basemodel2';
import { effectiveBaseModelOf } from '../reconcile';
import {
  SEED,
  defaultSamplerPresets,
  SDXL_FULL_AR,
  aspectRatioDef,
  controlNetsDef,
  imagesDef,
  workflowScoped,
  resourcesDef,
  selectDef,
  sliderDef,
  vaeDef,
  type AspectRatioValue,
  type ImageEntry,
} from '../defs';
import { familyScope, textBlock, type FamilyExt, narrowKey } from '../shared';
import { upscalerDef } from '../workflows/image-upscale.graph';

/**
 * Stable Diffusion family (SD1 / SDXL / Pony / Illustrious / NoobAI).
 */

const MAX_UPSCALE_RESOLUTION = 3840;

/** createVariant takes sizes in multiples of 16, from 64 to 3840 per side. */
export const toVariantSize = (n: number) =>
  Math.min(MAX_UPSCALE_RESOLUTION, Math.max(64, Math.round(n / 16) * 16));

const DENOISE_ALWAYS = [
  'img2img',
  'txt2img:face-fix',
  'img2img:face-fix',
  'txt2img:hires-fix',
  'img2img:hires-fix',
];

const SAMPLER = selectDef({ options: samplers, presets: defaultSamplerPresets });
const CFG = sliderDef({
  min: 1,
  max: 10,
  step: 0.5,
  default: 7,
  presets: [
    { label: 'Creative', value: 4 },
    { label: 'Balanced', value: 7 },
    { label: 'Precise', value: 10 },
  ],
});
const STEPS = sliderDef({
  min: 10,
  max: 50,
  default: 30,
  presets: [
    { label: 'Fast', value: 20 },
    { label: 'Balanced', value: 30 },
    { label: 'High', value: 40 },
  ],
});
const CLIP_SKIP = sliderDef({ min: 1, max: 3, default: 2 });

/** The orchestrator takes 12 LoRAs and embeddings per order, and Draft's own LoRA is one of them. */
const DRAFT_MAX_RESOURCES = 11;

// Draft's narrow ranges would clamp the stored values one-way, so draft keeps its own, per
// surface since SD1's and SDXL's ranges differ too.
const draftScope = (surface: string) => rootScope(DRAFT_WORKFLOW, surface);

const hasImages = (images: ImageEntry[] | undefined) => Array.isArray(images) && images.length > 0;

const upscaleDims = (
  workflow: string,
  images: ImageEntry[] | undefined,
  aspectRatio: AspectRatioValue | undefined
) => {
  if (!workflow.includes('hires')) return undefined;
  const w = images?.[0]?.width ?? aspectRatio?.width;
  const h = images?.[0]?.height ?? aspectRatio?.height;
  if (!w || !h) return undefined;
  const scale =
    Math.max(w, h) * 1.5 <= MAX_UPSCALE_RESOLUTION ? 1.5 : MAX_UPSCALE_RESOLUTION / Math.max(w, h);
  return { width: toVariantSize(w * scale), height: toVariantSize(h * scale) };
};

export const sd = defineGraph<FamilyExt>({ scope: familyScope })
  .field('model', ({ _ext }) =>
    checkpointDef({
      baseModel: _ext.baseModel,
      workflow: _ext.workflow,
      ext: _ext,
      modelWins: true,
    })
  )
  // An unlocked model from another surface drags the surface with it (when the
  // workflow allows). The selection stays in the
  // hub field (shadowed off the wire); this derived value carries the wire
  // name, and everything surface-dependent below reads IT.
  .computed('effectiveBaseModel', ({ model, _ext }) =>
    effectiveBaseModelOf(model, _ext.baseModel, _ext.workflow)
  )
  .computed(
    'effectiveSurface',
    ({ effectiveBaseModel }) =>
      narrowKey(
        ['SD1', 'SDXL', 'Pony', 'Illustrious', 'NoobAI'],
        getSurfaceKeyFor(effectiveBaseModel) ?? ''
      ),
    { emit: 'surface' }
  )
  .field(
    'images',
    workflowScoped(({ _ext }) => (_ext.workflow.startsWith('img2img') ? imagesDef({}) : null))
  )
  .field('resources', ({ effectiveBaseModel, _ext }) => {
    const { maxResources } = _ext.limits;
    if (_ext.workflow !== DRAFT_WORKFLOW || maxResources <= DRAFT_MAX_RESOURCES)
      return resourcesDef({ baseModel: effectiveBaseModel, limit: maxResources });
    return resourcesDef({
      baseModel: effectiveBaseModel,
      limit: DRAFT_MAX_RESOURCES,
      limitMessage: `Draft mode adds a LoRA of its own, so you can use up to ${DRAFT_MAX_RESOURCES} additional resources`,
    });
  })
  .field('vae', ({ effectiveBaseModel }) => vaeDef({ baseModel: effectiveBaseModel }))
  .field('aspectRatio', ({ images, effectiveSurface }) =>
    hasImages(images)
      ? null
      : effectiveSurface === 'SD1'
      ? aspectRatioDef({ options: sd1AspectRatioBuckets, custom: sd1CustomDimensionLimits })
      : SDXL_FULL_AR
  )
  .use(textBlock)
  .field('sampler', ({ effectiveSurface, _ext }) => {
    if (_ext.workflow !== DRAFT_WORKFLOW) return SAMPLER;
    const { sampler } = getSdDraftMode(effectiveSurface);
    return {
      ...selectDef({ options: [sampler], default: sampler }),
      scope: draftScope(effectiveSurface),
    };
  })
  .field('cfgScale', ({ effectiveSurface, _ext }) => {
    if (_ext.workflow !== DRAFT_WORKFLOW) return CFG;
    const { cfgScale } = getSdDraftMode(effectiveSurface);
    return { ...sliderDef({ ...cfgScale, step: 0.5 }), scope: draftScope(effectiveSurface) };
  })
  .field('steps', ({ effectiveSurface, _ext }) => {
    if (_ext.workflow !== DRAFT_WORKFLOW) return STEPS;
    const { steps } = getSdDraftMode(effectiveSurface);
    return { ...sliderDef(steps), scope: draftScope(effectiveSurface) };
  })
  .field('clipSkip', CLIP_SKIP)
  .field('controlNets', ({ effectiveSurface, _ext }) =>
    _ext.workflow === 'txt2img'
      ? controlNetsDef({
          preprocessors:
            effectiveSurface === 'SD1' ? sd1ControlNetPreprocessors : sdxlControlNetPreprocessors,
          limit: 1,
        })
      : null
  )
  .field('seed', SEED)
  .field('denoise', ({ images, _ext }) => {
    const alwaysShow = DENOISE_ALWAYS.includes(_ext.workflow);
    const showForTxt2imgImages = _ext.workflow === 'txt2img' && hasImages(images);
    if (!(alwaysShow || showForTxt2imgImages)) return null;
    const isImg2Img = _ext.workflow === 'img2img';
    const max = alwaysShow || isImg2Img || hasImages(images) ? 1 : 0.75;
    return sliderDef({ min: 0, max, step: 0.01, default: 0.75 });
  })
  .field(
    'upscaler',
    workflowScoped(({ images, aspectRatio, _ext }) => {
      if (!_ext.workflow.endsWith(':hires-fix')) return null;
      const source = {
        width: images?.[0]?.width ?? aspectRatio?.width,
        height: images?.[0]?.height ?? aspectRatio?.height,
      };
      const target = upscaleDims(_ext.workflow, images, aspectRatio);
      const run =
        target && source.width ? { source, scale: target.width / source.width } : undefined;
      return upscalerDef(_ext.gateRules, run);
    })
  )
  .computed(
    'upscaleWidth',
    ({ images, aspectRatio, _ext }) => upscaleDims(_ext.workflow, images, aspectRatio)?.width
  )
  .computed(
    'upscaleHeight',
    ({ images, aspectRatio, _ext }) => upscaleDims(_ext.workflow, images, aspectRatio)?.height
  );
