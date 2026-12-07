/** Flux.3 handler for the form-graph lane — one fal-engine imageGen step. */

import type { ImageGenStepTemplate } from '@civitai/orchestration-client';
import type {
  Flux3CreateFalImageGenInput,
  Flux3EditFalImageGenInput,
} from '@civitai/orchestration-client';
import { flux3VersionIds } from '~/shared/form-graph/generation/image/flux3.graph';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

type Flux3AspectRatio = NonNullable<Flux3CreateFalImageGenInput['aspectRatio']>;

export const createFlux3Input = defineHandler<EcosystemData<'Flux3'>, [ImageGenStepTemplate]>(
  (data) => {
    const baseInput = {
      engine: 'fal' as const,
      model: 'flux3' as const,
      version: data.model?.id === flux3VersionIds['3.1'] ? ('3.1' as const) : undefined,
      prompt: data.prompt ?? '',
      quantity: data.quantity ?? 1,
      resolution: data.resolution,
      enhancePrompt: data.enablePromptExpansion,
    };

    if (!(data.workflow ?? '').startsWith('txt')) {
      return [
        {
          $type: 'imageGen',
          input: removeEmpty<Flux3EditFalImageGenInput>({
            ...baseInput,
            operation: 'editImage',
            aspectRatio: 'auto', // output follows the first reference
            images: data.images?.map((x) => x.url) ?? [],
          }),
        },
      ];
    }

    return [
      {
        $type: 'imageGen',
        input: removeEmpty<Flux3CreateFalImageGenInput>({
          ...baseInput,
          operation: 'createImage',
          aspectRatio: data.aspectRatio?.value as Flux3AspectRatio | undefined,
        }),
      },
    ];
  }
);
