/** HappyWan handler for the form-graph lane. */

import type {
  HappyWanImageToVideoInputWritable,
  HappyWanReferenceToVideoInputWritable,
  HappyWanTextToVideoInputWritable,
  VideoGenStepTemplateWritable,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

type ReferenceMode = NonNullable<HappyWanReferenceToVideoInputWritable['mode']>;

const referenceModes: Record<string, ReferenceMode> = {
  'img2vid:ref2vid': 'reference',
  'vid2vid:edit': 'edit',
  'vid2vid:extend': 'extend',
};

export const createHappyWanInput = defineHandler<
  EcosystemData<'HappyWan'>,
  [VideoGenStepTemplateWritable]
>((data) => {
  const base = {
    engine: 'happyWan' as const,
    prompt: data.prompt,
    resolution: data.resolution,
    duration: data.duration,
    seed: data.seed,
    generateAudio: data.generateAudio,
    enhancePrompt: data.enablePromptEnhancer,
    usePrime: data.usePrime,
  };
  const images = data.images?.map((x) => x.url) ?? [];

  const mode = referenceModes[data.workflow];
  if (mode) {
    const video = data.video?.url;
    if (mode !== 'reference' && !video)
      throw new Error(`A source video is required for ${data.workflow}`);
    if (mode === 'reference' && !images.length)
      throw new Error('At least one reference image is required for img2vid:ref2vid');
    return [
      {
        $type: 'videoGen',
        input: removeEmpty({
          ...base,
          operation: 'referenceToVideo',
          mode,
          images,
          referenceVideos: video ? [video] : undefined,
          aspectRatio: data.aspectRatio
            ?.value as HappyWanReferenceToVideoInputWritable['aspectRatio'],
        } satisfies HappyWanReferenceToVideoInputWritable),
      },
    ];
  }

  if (data.workflow.startsWith('img2vid')) {
    const [startImage, endImage] = images;
    if (!startImage) throw new Error(`A first frame is required for ${data.workflow}`);
    return [
      {
        $type: 'videoGen',
        input: removeEmpty({
          ...base,
          operation: 'imageToVideo',
          startImage,
          endImage,
        } satisfies HappyWanImageToVideoInputWritable),
      },
    ];
  }

  return [
    {
      $type: 'videoGen',
      input: removeEmpty({
        ...base,
        operation: 'textToVideo',
        aspectRatio: data.aspectRatio?.value as HappyWanTextToVideoInputWritable['aspectRatio'],
      } satisfies HappyWanTextToVideoInputWritable),
    },
  ];
});
