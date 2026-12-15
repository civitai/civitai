/**
 * Flux.3 Klein handler for the form-graph lane — one fal-engine imageGen step. The
 * model version derives from the ecosystem; the distilled model takes no steps/cfg.
 */

import type {
  Flux3KleinCreateFalImageGenInput,
  Flux3KleinEditFalImageGenInput,
  ImageGenStepTemplate,
} from '@civitai/orchestration-client';
import { flux3KleinModeOf } from '~/shared/form-graph/generation/image/flux3-klein.graph';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { EcosystemData } from './types';

export const createFlux3KleinInput = defineHandler<
  EcosystemData<'Flux3Klein' | 'Flux3Klein_base'>,
  [ImageGenStepTemplate]
>((data, ctx) => {
  const modelVersion = flux3KleinModeOf(data.ecosystem);
  const isBase = modelVersion === 'base';
  const baseInput = {
    engine: 'fal' as const,
    model: 'flux3Klein' as const,
    modelVersion,
    prompt: data.prompt ?? '',
    negativePrompt: isBase ? data.negativePrompt : undefined,
    width: data.aspectRatio?.width,
    height: data.aspectRatio?.height,
    steps: isBase && 'steps' in data ? data.steps : undefined,
    cfgScale: isBase && 'cfgScale' in data ? data.cfgScale : undefined,
    quantity: data.quantity ?? 1,
    seed: data.seed,
    loras: resourcesToLoras(data.resources, ctx.airs),
  };

  if (data.images?.length) {
    return [
      {
        $type: 'imageGen',
        input: removeEmpty<Flux3KleinEditFalImageGenInput>({
          ...baseInput,
          operation: 'editImage',
          images: data.images.map((x) => x.url),
        }),
      },
    ];
  }

  return [
    {
      $type: 'imageGen',
      input: removeEmpty<Flux3KleinCreateFalImageGenInput>({
        ...baseInput,
        operation: 'createImage',
      }),
    },
  ];
});
