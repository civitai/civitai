/** Nano Banana handler for the form-graph lane — gemini/google engines by mode. */

import type {
  Gemini25FlashCreateImageGenInput,
  ImageGenStepTemplate,
  NanoBanana2ImageGenInput,
  NanoBanana2LiteImageGenInput,
  NanoBananaProImageGenInput,
} from '@civitai/orchestration-client';
import type {
  NanoBanana21ImageGenInput,
  NanoBanana3ImageGenInput,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import type { EcosystemData } from './types';

/** The orchestrator's `quantity` maximum for nano-banana-3. */
const NANO_BANANA_3_MAX_IMAGES = 6;

export const createNanoBananaInput = defineHandler<
  EcosystemData<'NanoBanana'>,
  [ImageGenStepTemplate]
>((data) => {
  const quantity = data.quantity ?? 1;

  if (data.nanoBananaMode === 'standard') {
    if (data.images?.length) throw new Error('Nano Banana Standard cannot edit images');
    return [
      {
        $type: 'imageGen',
        input: removeEmpty({
          engine: 'gemini',
          model: '2.5-flash',
          operation: 'createImage',
          prompt: data.prompt,
          quantity,
          seed: data.seed,
        }) as Gemini25FlashCreateImageGenInput,
      },
    ];
  }

  if (data.nanoBananaMode === 'v2') {
    return [
      {
        $type: 'imageGen',
        input: removeEmpty({
          engine: 'google',
          model: 'nano-banana-2',
          prompt: data.prompt,
          aspectRatio: data.aspectRatio?.value,
          resolution: data.resolution,
          images: data.images?.map((x) => x.url),
          quantity,
          seed: data.seed,
          enableWebSearch: data.enableWebSearch,
        }) as NanoBanana2ImageGenInput,
      },
    ];
  }

  if (data.nanoBananaMode === 'v21') {
    return [
      {
        $type: 'imageGen',
        input: removeEmpty({
          engine: 'google',
          model: 'nano-banana-2.1',
          prompt: data.prompt,
          aspectRatio: data.aspectRatio?.value,
          resolution: data.resolution,
          images: data.images?.map((x) => x.url),
          quantity,
        }) as NanoBanana21ImageGenInput,
      },
    ];
  }

  if (data.nanoBananaMode === 'v3') {
    return [
      {
        $type: 'imageGen',
        input: removeEmpty({
          engine: 'google',
          model: 'nano-banana-3',
          prompt: data.prompt,
          aspectRatio: data.aspectRatio?.value,
          resolution: data.resolution,
          images: data.images?.map((x) => x.url),
          quantity: Math.min(quantity, NANO_BANANA_3_MAX_IMAGES),
          thinkingLevel: data.thinkingMode,
          outputFormat: data.outputFormat,
          background: data.transparent ? 'transparent' : undefined,
        }) as NanoBanana3ImageGenInput,
      },
    ];
  }

  if (data.nanoBananaMode === 'v2lite') {
    return [
      {
        $type: 'imageGen',
        input: removeEmpty({
          engine: 'google',
          model: 'nano-banana-2-lite',
          prompt: data.prompt,
          aspectRatio: data.aspectRatio?.value,
          images: data.images?.map((x) => x.url),
          quantity,
          seed: data.seed,
        }) as NanoBanana2LiteImageGenInput,
      },
    ];
  }

  return [
    {
      $type: 'imageGen',
      input: removeEmpty({
        engine: 'google',
        model: 'nano-banana-pro',
        prompt: data.prompt,
        negativePrompt: undefined,
        width: data.aspectRatio?.width,
        height: data.aspectRatio?.height,
        aspectRatio: data.aspectRatio?.value,
        resolution: data.resolution,
        outputFormat: data.outputFormat,
        images: data.images?.map((x) => x.url),
        quantity,
        seed: data.seed,
      }) as NanoBananaProImageGenInput,
    },
  ];
});
