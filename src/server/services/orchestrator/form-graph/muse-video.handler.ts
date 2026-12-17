/** Muse Video 2 handler for the form-graph lane — one muse-v2 videoGen step. */

import type {
  MuseV2VideoGenInputWritable,
  VideoGenStepTemplateWritable,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

type Operation = NonNullable<MuseV2VideoGenInputWritable['operation']>;

const operations: Record<string, Operation> = {
  txt2vid: 'textToVideo',
  img2vid: 'imageToVideo',
  'img2vid:ref2vid': 'referenceToVideo',
  'vid2vid:extend': 'extendVideo',
  'vid2vid:edit': 'videoToVideo',
};

export const createMuseVideoInput = defineHandler<
  EcosystemData<'MuseVideo'>,
  [VideoGenStepTemplateWritable]
>((data) => {
  const operation = operations[data.workflow];
  if (!operation) throw new Error(`Muse Video 2 does not run ${data.workflow}`);

  const images = data.images?.map((x) => x.url) ?? [];
  const video = data.video?.url;
  if ((operation === 'extendVideo' || operation === 'videoToVideo') && !video)
    throw new Error(`A source video is required for ${data.workflow}`);
  if (operation === 'imageToVideo' && !images[0])
    throw new Error('A first frame is required for img2vid');
  if (operation === 'referenceToVideo' && !images.length)
    throw new Error('At least one reference image is required for img2vid:ref2vid');

  // The API refuses images on text and image to video, and videos outside videoToVideo.
  const takesImages =
    operation === 'referenceToVideo' || operation === 'extendVideo' || operation === 'videoToVideo';

  return [
    {
      $type: 'videoGen',
      input: removeEmpty({
        engine: 'muse-v2',
        operation,
        prompt: data.prompt,
        duration: data.duration,
        aspectRatio: data.aspectRatio?.value as MuseV2VideoGenInputWritable['aspectRatio'],
        sourceImage: operation === 'imageToVideo' ? images[0] : undefined,
        sourceVideo: operation === 'extendVideo' ? video : undefined,
        videos: operation === 'videoToVideo' && video ? [video] : undefined,
        images: takesImages && images.length ? images : undefined,
      } satisfies MuseV2VideoGenInputWritable),
    },
  ];
});
