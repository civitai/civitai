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
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { SurfaceData } from './types';

type MossImageInput = ComfyMossImageSftCreateImageInput | ComfyMossImageBaseCreateImageInput;

export const createMossImageInput = defineHandler<SurfaceData<'MossImage'>, [ImageGenStepTemplate]>(
  (data, ctx) => {
    const model = mossImageModelOf(data.model);
    // `model` already selects the official weights; any other checkpoint rides as diffusionModel.
    const diffusionModel =
      data.model && data.model.id !== mossImageVersionIds[model]
        ? ctx.airs.getOrThrow(data.model.id)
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
  }
);
