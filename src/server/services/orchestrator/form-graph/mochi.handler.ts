/** Mochi handler for the form-graph lane — one mochi-engine videoGen step. */

import type { MochiVideoGenInput, VideoGenStepTemplate } from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { SurfaceData } from './types';

export const createMochiInput = defineHandler<SurfaceData<'Mochi'>, [VideoGenStepTemplate]>(
  (data) => [
    {
      $type: 'videoGen',
      input: removeEmpty({
        engine: 'mochi',
        prompt: data.prompt,
        quantity: data.quantity ?? 1,
        seed: data.seed,
        enhancePrompt: data.enablePromptEnhancer,
      }) as MochiVideoGenInput,
    },
  ]
);
