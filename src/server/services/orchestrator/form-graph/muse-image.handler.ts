/** Muse Image handler for the form-graph lane — one fal-engine imageGen step. */

import type {
  ImageGenStepTemplate,
  MuseImage2CreateFalImageGenInput,
  MuseImage2EditFalImageGenInput,
  MuseImageCreateFalImageGenInput,
  MuseImageEditFalImageGenInput,
} from '@civitai/orchestration-client';
import { isMuseImage2 } from '~/shared/form-graph/generation/image/muse-image.graph';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

type MuseImageAspectRatio = NonNullable<MuseImageCreateFalImageGenInput['aspectRatio']>;

export const createMuseImageInput = defineHandler<
  EcosystemData<'MuseImage'>,
  [ImageGenStepTemplate]
>((data) => {
  const base = {
    engine: 'fal' as const,
    prompt: data.prompt,
    quantity: data.quantity ?? 1,
    outputFormat: data.outputFormat,
  };
  const isEdit = !(data.workflow ?? '').startsWith('txt');
  const images = data.images?.map((x) => x.url) ?? [];
  const aspectRatio = data.aspectRatio?.value;

  if (isMuseImage2(data.model?.id)) {
    const v2 = { ...base, model: 'museImage2' as const };
    return [
      {
        $type: 'imageGen',
        input: isEdit
          ? removeEmpty({
              ...v2,
              operation: 'editImage',
              // Edit derives the ratio from the reference images.
              aspectRatio: 'auto',
              images,
            } satisfies MuseImage2EditFalImageGenInput)
          : removeEmpty({
              ...v2,
              operation: 'createImage',
              aspectRatio,
            } satisfies MuseImage2CreateFalImageGenInput),
      },
    ];
  }

  const v1 = { ...base, model: 'museImage' as const };
  return [
    {
      $type: 'imageGen',
      input: isEdit
        ? removeEmpty({
            ...v1,
            operation: 'editImage',
            aspectRatio: 'auto',
            images,
          } satisfies MuseImageEditFalImageGenInput)
        : removeEmpty({
            ...v1,
            operation: 'createImage',
            aspectRatio: aspectRatio as MuseImageAspectRatio | undefined,
          } satisfies MuseImageCreateFalImageGenInput),
    },
  ];
});
