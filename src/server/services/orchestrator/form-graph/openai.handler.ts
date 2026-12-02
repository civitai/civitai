/** OpenAI handler for the form-graph lane — gpt-image 2/2.5, create/edit. */

import type {
  ImageGenStepTemplate,
  OpenAiGpt2CreateImageInput,
  OpenAiGpt2EditImageInput,
  OpenAiGpt25FlareCreateImageInput,
  OpenAiGpt25FlareEditImageInput,
  OpenAiGpt25SunburstCreateImageInput,
  OpenAiGpt25SunburstEditImageInput,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { openaiVersionIds } from '~/shared/form-graph/generation/image/openai.graph';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

type OpenAIModel = 'gpt-image-2' | 'gpt-image-2.5-flare' | 'gpt-image-2.5-sunburst';
const versionIdToModel = new Map<number, OpenAIModel>([
  [openaiVersionIds.v2, 'gpt-image-2'],
  [openaiVersionIds['v2.5-flare'], 'gpt-image-2.5-flare'],
  [openaiVersionIds['v2.5-sunburst'], 'gpt-image-2.5-sunburst'],
]);

export const createOpenAIInput = defineHandler<EcosystemData<'OpenAI'>, [ImageGenStepTemplate]>(
  (data) => {
    const model: OpenAIModel =
      (data.model?.id != null ? versionIdToModel.get(data.model.id) : undefined) ?? 'gpt-image-2';
    const { width, height } = data.aspectRatio ?? { width: 1024, height: 1024 };

    const base = {
      engine: 'openai' as const,
      model,
      prompt: data.prompt,
      quality: data.quality,
      quantity: Math.min(data.quantity ?? 1, 10),
      width,
      height,
    };

    return [
      {
        $type: 'imageGen',
        input: removeEmpty(
          data.images?.length
            ? { ...base, operation: 'editImage', images: data.images.map((x) => x.url) }
            : { ...base, operation: 'createImage' }
        ) as
          | OpenAiGpt2CreateImageInput
          | OpenAiGpt2EditImageInput
          | OpenAiGpt25FlareCreateImageInput
          | OpenAiGpt25FlareEditImageInput
          | OpenAiGpt25SunburstCreateImageInput
          | OpenAiGpt25SunburstEditImageInput,
      },
    ];
  }
);
