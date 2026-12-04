import type { ImageGenStepTemplateWritable } from '@civitai/orchestration-client';
import { defineHandler } from '../handlers/handler-factory';
import { buildMingStep } from '../handlers/ming-input';
import { resourcesToLoras, type EcosystemData } from './types';

export const createMingInput = defineHandler<EcosystemData<'Ming'>, [ImageGenStepTemplateWritable]>(
  (data, ctx) => [
    buildMingStep(data, {
      loras: resourcesToLoras(data.resources, ctx.airs),
      diffusionModel: data.model ? ctx.airs.getOrThrow(data.model.id) : undefined,
    }),
  ]
);
