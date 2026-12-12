import type { ImageGenStepTemplateWritable } from '@civitai/orchestration-client';
import { defineHandler } from '../handlers/handler-factory';
import { buildMingStep } from '../handlers/ming-input';
import { resourcesToLoras, type SurfaceData } from './types';

export const createMingInput = defineHandler<SurfaceData<'Ming'>, [ImageGenStepTemplateWritable]>(
  (data, ctx) => [
    buildMingStep(data, {
      loras: resourcesToLoras(data.resources, ctx.airs),
      diffusionModel: data.model ? ctx.airs.getOrThrow(data.model.id) : undefined,
    }),
  ]
);
