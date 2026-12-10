import type {
  ComfyMossImageBaseCreateImageInput,
  ComfyMossImageSftCreateImageInput,
  ComfySampler,
  ComfyScheduler,
  ImageGenStepTemplate,
} from '@civitai/orchestration-client';
import {
  mossImageModelOf,
  mossImageVersionIds,
} from '~/shared/form-graph/generation/image/moss-image.graph';
import { parseAIRSafe } from '~/shared/utils/air';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { EcosystemData } from './types';

type MossImageInput = ComfyMossImageSftCreateImageInput | ComfyMossImageBaseCreateImageInput;

export const createMossImageInput = defineHandler<
  EcosystemData<'MossImage'>,
  [ImageGenStepTemplate]
>((data, ctx) => {
  const model = mossImageModelOf(data.model);
  // `model` already selects the official weights; any other checkpoint rides as diffusionModel, and
  // so does an official one pinned to a file other than its default.
  const checkpointAir = data.model ? ctx.airs.getOrThrow(data.model.id) : undefined;
  const diffusionModel =
    checkpointAir &&
    (data.model?.id !== mossImageVersionIds[model] || parseAIRSafe(checkpointAir)?.modelFileId)
      ? checkpointAir
      : undefined;

  return [
    {
      $type: 'imageGen',
      input: removeEmpty<MossImageInput>({
        engine: 'comfy',
        ecosystem: 'mossImage',
        model,
        operation: 'createImage',
        diffusionModel,
        prompt: data.prompt,
        negativePrompt: data.negativePrompt,
        width: data.aspectRatio?.width,
        height: data.aspectRatio?.height,
        steps: data.steps,
        cfgScale: data.cfgScale,
        sampler: data.sampler as ComfySampler,
        scheduler: data.scheduler as ComfyScheduler,
        quantity: data.quantity ?? 1,
        seed: data.seed,
        loras: resourcesToLoras(data.resources, ctx.airs),
      }),
    },
  ];
});
