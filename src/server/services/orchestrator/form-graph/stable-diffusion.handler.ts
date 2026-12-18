/** SD family handler for the form-graph lane (SD1 / SDXL / Pony / Illustrious / NoobAI). */

import type {
  ImageFaceFixInputWritable,
  ImageFaceFixStepTemplateWritable,
  ImageGenStepTemplateWritable,
  ImageUpscalerInputWritable,
  ImageUpscalerStepTemplateWritable,
  PreprocessImageStepTemplateWritable,
  StepReference,
} from '@civitai/orchestration-client';
import type {
  ComfySd1CreateImageGenInput,
  ComfySd1VariantImageGenInputWritable,
  ComfySdxlCreateImageGenInput,
  ComfySdxlVariantImageGenInputWritable,
  Sd1CreateImageGenInput,
  SdxlCreateImageGenInput,
} from '@civitai/orchestration-client';
import { upscalerStepModel } from '~/shared/form-graph/generation/workflows/image-upscale.graph';
import {
  clampToRange,
  DRAFT_WORKFLOW,
  getSdDraftMode,
  samplersToComfySamplers,
  samplersToSdCppSamplers,
  usesComfyEngine,
} from '~/shared/constants/generation.constants';
import { toVariantSize } from '~/shared/form-graph/generation/image/sd.graph';
import { removeEmpty } from '~/utils/object-helpers';
import { getRandomInt } from '~/utils/number-helpers';
import { maxRandomSeed } from '~/server/common/constants';
import { defineHandler } from '../handlers/handler-factory';
import { buildControlNetSteps } from '../handlers/controlnets.helper';
import { buildStepRef } from '../step-ref';
import type { EcosystemData } from './types';

const IMAGE_GEN_ECOSYSTEM: Record<string, 'sd1' | 'sdxl' | undefined> = {
  SD1: 'sd1',
  SDXL: 'sdxl',
  Pony: 'sdxl',
  Illustrious: 'sdxl',
  NoobAI: 'sdxl',
};

type SdStep =
  | ImageGenStepTemplateWritable
  | ImageFaceFixStepTemplateWritable
  | ImageUpscalerStepTemplateWritable
  | PreprocessImageStepTemplateWritable;

type Pass = 'faceFix' | 'hires' | undefined;
const passOf = (workflow: string): Pass =>
  workflow.endsWith(':face-fix')
    ? 'faceFix'
    : workflow.endsWith(':hires-fix')
    ? 'hires'
    : undefined;

export const createStableDiffusionInput = defineHandler<
  EcosystemData<'SD1' | 'SDXL' | 'Pony' | 'Illustrious' | 'NoobAI'>,
  SdStep[]
>(async (data, ctx) => {
  if (!data.model) throw new Error('Model is required for SD family workflows');
  if (!data.aspectRatio && !data.images?.length)
    throw new Error('Aspect ratio is required for SD family workflows');

  const workflow = data.workflow ?? 'txt2img';
  const sourceImage = data.images?.[0];
  const pass = passOf(workflow);
  // Hidden passes show only if a later pass fails; png/webp there bills non-members a format fee
  // for output they never see.
  const hiddenFormat = ctx.user.isMember ? data.outputFormat : 'jpeg';

  const userResources = data.resources ?? [];
  const draft = workflow === DRAFT_WORKFLOW ? getSdDraftMode(data.ecosystem) : undefined;
  const sampler = draft ? draft.sampler : data.sampler ?? 'Euler';
  const steps = draft ? clampToRange(data.steps, draft.steps) : data.steps ?? 25;
  const cfgScale = draft ? clampToRange(data.cfgScale, draft.cfgScale) : data.cfgScale ?? 7;
  const quantity = data.quantity ?? 1;

  const seed = data.seed ?? getRandomInt(quantity, maxRandomSeed) - quantity;

  const ecosystem = IMAGE_GEN_ECOSYSTEM[data.ecosystem];
  if (!ecosystem) throw new Error(`No imageGen ecosystem for ${data.ecosystem}`);
  const embeddings = userResources.filter((r) => r.model?.type === 'TextualInversion');

  const loras: Record<string, number> = {};
  for (const r of userResources) {
    if (r.model?.type === 'TextualInversion') continue;
    loras[ctx.airs.getOrThrow(r.id)] = r.strength ?? 1;
  }
  if (draft) loras[draft.air] = 1;

  const pipeline = {
    checkpointModel: ctx.airs.getOrThrow(data.model.id),
    prompt: data.prompt ?? '',
    negativePrompt: data.negativePrompt,
    steps,
    cfgScale,
    outputFormat: data.outputFormat,
    loras: Object.keys(loras).length ? loras : undefined,
    vaeModel: data.vae ? ctx.airs.getOrThrow(data.vae.id) : undefined,
    ...(data.clipSkip != null ? { clipSkip: data.clipSkip } : {}),
    ...(embeddings.length ? { embeddings: embeddings.map((r) => ctx.airs.getOrThrow(r.id)) } : {}),
  };
  const comfySampler =
    samplersToComfySamplers[sampler as keyof typeof samplersToComfySamplers] ??
    samplersToComfySamplers['undefined'];
  const comfy = {
    ...pipeline,
    ecosystem,
    engine: 'comfy' as const,
    sampler: comfySampler.sampler,
    scheduler: comfySampler.scheduler,
  };

  const out: SdStep[] = [];
  const push = (step: SdStep) => {
    out.push(step);
    return ctx.baseStepIndex + out.length - 1;
  };

  const variant = (
    image: string | StepReference,
    size: { width?: number; height?: number },
    variantSeed: number,
    variantQuantity: number
  ) => {
    const input: ComfySd1VariantImageGenInputWritable | ComfySdxlVariantImageGenInputWritable = {
      ...comfy,
      operation: 'createVariant',
      image,
      width: size.width === undefined ? undefined : toVariantSize(size.width),
      height: size.height === undefined ? undefined : toVariantSize(size.height),
      strength: data.denoise,
      seed: variantSeed,
      quantity: variantQuantity,
    };
    push({ $type: 'imageGen', input: removeEmpty(input) });
  };

  const faceFix = (image: string | StepReference, fixSeed: number, fixQuantity: number) => {
    const input: ImageFaceFixInputWritable = {
      ...pipeline,
      image,
      sampler: comfySampler.sampler,
      scheduler: comfySampler.scheduler,
      strength: data.denoise,
      seed: fixSeed,
      quantity: fixQuantity,
    };
    push({ $type: 'imageFaceFix', input: removeEmpty(input) });
  };

  const hires = (
    image: string | StepReference,
    source: { width?: number; height?: number },
    hiresSeed: number,
    hiresQuantity: number
  ) => {
    const target = { width: data.upscaleWidth, height: data.upscaleHeight };
    if (!source.width || !target.width || !target.height)
      throw new Error('Hires fix needs source and upscale dimensions');
    if (!data.upscaler) throw new Error('Hires fix needs an upscaler');
    const scale = target.width / source.width;
    const input: ImageUpscalerInputWritable = {
      engine: 'comfy',
      image,
      model: upscalerStepModel(
        data.upscaler.id,
        ctx.airs.getOrThrow(data.upscaler.id),
        source,
        scale
      ),
      scale,
      outputFormat: hiddenFormat,
    };
    const upscaleIndex = push({
      $type: 'imageUpscaler',
      input,
      metadata: { suppressOutput: true },
    });
    variant(buildStepRef(upscaleIndex, 'output.blob.url'), target, hiresSeed, hiresQuantity);
  };

  if (sourceImage && (pass || workflow === 'img2img')) {
    if (!sourceImage.url) throw new Error('Source image is required when images are provided');
    if (pass === 'faceFix') faceFix(sourceImage.url, seed, quantity);
    else if (pass === 'hires') hires(sourceImage.url, sourceImage, seed, quantity);
    else variant(sourceImage.url, sourceImage, seed, quantity);
    return out;
  }

  if (pass) {
    const size = { width: data.aspectRatio?.width, height: data.aspectRatio?.height };
    // Shown: each base image is delivered beside its fixed image, as the Comfy templates did.
    const create: ComfySd1CreateImageGenInput | ComfySdxlCreateImageGenInput = {
      ...comfy,
      operation: 'createImage',
      ...size,
      seed,
      quantity,
    };
    const generateIndex = push({ $type: 'imageGen', input: removeEmpty(create) });
    for (let i = 0; i < quantity; i++) {
      const image = buildStepRef(generateIndex, `output.images[${i}].url`);
      if (pass === 'faceFix') faceFix(image, seed + i, 1);
      else hires(image, size, seed + i, 1);
    }
    return out;
  }

  const { preprocessSteps, controlNets } = buildControlNetSteps(
    data.controlNets,
    ctx.baseStepIndex
  );

  // The sdcpp inputs carry no `controlNets` field, so a ControlNet request must name comfy.
  const comfyEngine =
    controlNets.length > 0 ||
    usesComfyEngine({
      ecosystem: data.ecosystem,
      enhancedCompatibility: data.enhancedCompatibility,
    });

  const shared = {
    ...pipeline,
    ecosystem,
    operation: 'createImage' as const,
    width: data.aspectRatio?.width,
    height: data.aspectRatio?.height,
    seed,
    quantity,
  };

  let input:
    | ComfySd1CreateImageGenInput
    | ComfySdxlCreateImageGenInput
    | Sd1CreateImageGenInput
    | SdxlCreateImageGenInput;
  if (comfyEngine) {
    input = {
      ...shared,
      engine: 'comfy',
      sampler: comfySampler.sampler,
      scheduler: comfySampler.scheduler,
      ...(controlNets.length ? { controlNets } : {}),
    };
  } else {
    const sdcpp =
      samplersToSdCppSamplers[sampler as keyof typeof samplersToSdCppSamplers] ??
      samplersToSdCppSamplers['undefined'];
    input = {
      ...shared,
      engine: 'sdcpp',
      sampleMethod: sdcpp.sampleMethod,
      schedule: sdcpp.schedule,
    };
  }

  return [...preprocessSteps, { $type: 'imageGen', input: removeEmpty(input) }];
});
