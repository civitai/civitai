/**
 * Flux2 Klein handler for the form-graph lane — imageGen steps; the variant
 * derives from the base model, and distilled variants pin steps/cfg.
 */

import type {
  Flux2KleinCreateImageInput,
  Flux2KleinEditImageInput,
  ImageGenStepTemplate,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import type { Flux2KleinMode } from '~/shared/form-graph/generation/image/flux2-klein.graph';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { SurfaceData } from './types';

type Flux2KleinInput = Flux2KleinCreateImageInput | Flux2KleinEditImageInput;

const baseModelToVariant: Record<string, Flux2KleinMode> = {
  'Flux.2 Klein 9B': '9b',
  'Flux.2 Klein 9B-base': '9b-base',
  'Flux.2 Klein 4B': '4b',
  'Flux.2 Klein 4B-base': '4b-base',
};

const variantDefaults: Record<Flux2KleinMode, { steps: number; cfgScale: number }> = {
  '9b': { steps: 8, cfgScale: 1 },
  '9b-base': { steps: 20, cfgScale: 2.5 },
  '4b': { steps: 12, cfgScale: 1 },
  '4b-base': { steps: 20, cfgScale: 2.5 },
};

export const createFlux2KleinInput = defineHandler<
  SurfaceData<'Flux2Klein'>,
  [ImageGenStepTemplate]
>((data, ctx) => {
  const modelVersion = baseModelToVariant[data.baseModel] ?? '9b';
  const isDistilled = modelVersion === '9b' || modelVersion === '4b';
  // fal (9B) takes no sampler/scheduler; distilled 9B also ignores the negative prompt.
  const onFal = modelVersion === '9b' || modelVersion === '9b-base';
  const defaults = variantDefaults[modelVersion];

  const loras = resourcesToLoras(data.resources, ctx.airs);

  const hasImages = !!data.images?.length;

  // 4B distilled keeps its fixed steps; 9B uses the slider (distilled capped at 8 by fal).
  const steps = modelVersion === '4b' ? defaults.steps : data.steps ?? defaults.steps;
  const cfgScale = isDistilled
    ? defaults.cfgScale
    : ('cfgScale' in data ? data.cfgScale : undefined) ?? defaults.cfgScale;

  return [
    {
      $type: 'imageGen',
      input: removeEmpty({
        engine: 'flux2',
        model: 'klein',
        modelVersion,
        operation: hasImages ? 'editImage' : 'createImage',
        prompt: data.prompt,
        negativePrompt: modelVersion === '9b' ? undefined : data.negativePrompt,
        width: data.aspectRatio?.width,
        height: data.aspectRatio?.height,
        cfgScale,
        steps,
        sampleMethod: onFal ? undefined : ('sampler' in data ? data.sampler : undefined) ?? 'euler',
        schedule: onFal
          ? undefined
          : ('scheduler' in data ? data.scheduler : undefined) ?? 'simple',
        quantity: data.quantity ?? 1,
        seed: data.seed,
        loras,
        images: hasImages ? data.images?.map((x) => x.url) : undefined,
      }) as Flux2KleinInput,
    },
  ];
});
