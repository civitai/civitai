/** MiniMax H3 handler for the form-graph lane — comfy build vs API build. */

import type {
  ComfyMiniMaxH3ImageToVideoInput,
  ComfyMiniMaxH3ReferenceToVideoInput,
  MiniMaxH3VideoGenInput,
  VideoGenStepTemplateWritable,
} from '@civitai/orchestration-client';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import type {
  ComfyMiniMaxH3ControlVideoInputWritable,
  HeyGenVideoGenInput,
  MiniMaxH3MaxImageToVideoInput,
  MiniMaxH3MaxReferenceToVideoInput,
  MiniMaxH3MaxTextToVideoInput,
  PreprocessVideoStepTemplateWritable,
} from '@civitai/orchestration-client';
import { removeEmpty } from '~/utils/object-helpers';
import { resolveImageDimensions } from '~/utils/aspect-ratio-helpers';
import {
  MINIMAX_DEFAULT_ASPECT_RATIO,
  minimaxComfyAspectRatios,
} from '~/shared/form-graph/generation/video/minimax.graph';
import { buildControlVideoStep } from '../handlers/control-video.helper';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { EcosystemData } from './types';

const minimaxComfyDefaultAspectRatio =
  minimaxComfyAspectRatios.find((option) => option.value === MINIMAX_DEFAULT_ASPECT_RATIO) ??
  minimaxComfyAspectRatios[0];

export const createMiniMaxInput = defineHandler<
  EcosystemData<'MiniMaxH3'>,
  (VideoGenStepTemplateWritable | PreprocessVideoStepTemplateWritable)[]
>((data, ctx) => {
  const images = data.images;
  const isRef2Vid = data.workflow === 'img2vid:ref2vid';
  const hasImages = !!images?.length;

  const prompt = data.prompt?.trim();
  if (!prompt) throw throwBadRequestError('A prompt is required for MiniMax H3');

  if (data.minimaxVariant === 'comfy') {
    const shared = {
      engine: 'minimax-h3-comfy' as const,
      prompt,
      duration: data.duration,
      seed: data.seed,
      steps: data.steps,
      turbo: data.turbo,
      loras: resourcesToLoras(data.resources, ctx.airs),
      diffusionModel: data.model ? ctx.airs.getOrThrow(data.model.id) : undefined,
    };

    if (isRef2Vid) {
      const referenceImages = images?.map((x) => x.url) ?? [];
      if (!referenceImages.length)
        throw new Error('At least one reference image is required for img2vid:ref2vid');
      return [
        {
          $type: 'videoGen',
          input: removeEmpty<ComfyMiniMaxH3ReferenceToVideoInput>({
            ...shared,
            operation: 'referenceToVideo',
            images: referenceImages,
            width: data.aspectRatio?.width,
            height: data.aspectRatio?.height,
          }),
        },
      ];
    }

    // Gated to txt2vid in the graph; re-checked because a stale value reaching
    // here would fail as lost user input rather than as an error.
    const controlVideo =
      data.workflow === 'txt2vid'
        ? buildControlVideoStep(data.controlVideo, ctx.baseStepIndex)
        : undefined;
    if (controlVideo) {
      return [
        ...controlVideo.preprocessSteps,
        {
          $type: 'videoGen',
          input: removeEmpty<ComfyMiniMaxH3ControlVideoInputWritable>({
            ...shared,
            operation: 'controlVideo',
            ...controlVideo.control,
            width: data.aspectRatio?.width,
            height: data.aspectRatio?.height,
          }),
        },
      ];
    }

    const firstFrame = hasImages ? images?.[0]?.url : undefined;
    const lastFrame = images && images.length > 1 ? images[1]?.url : undefined;
    const { width, height } = resolveImageDimensions(
      images?.[0],
      minimaxComfyAspectRatios,
      data.aspectRatio ?? minimaxComfyDefaultAspectRatio
    );
    return [
      {
        $type: 'videoGen',
        input: removeEmpty<ComfyMiniMaxH3ImageToVideoInput>({
          ...shared,
          operation: 'imageToVideo',
          firstFrame,
          lastFrame,
          width,
          height,
        }),
      },
    ];
  }

  const firstFrameImage = !isRef2Vid && hasImages ? images?.[0]?.url : undefined;
  const lastFrameImage = !isRef2Vid && images && images.length > 1 ? images[1]?.url : undefined;
  const referenceImages = isRef2Vid && hasImages ? images?.map((x) => x.url) : undefined;
  const isFalOrHeyGen = data.minimaxVariant === 'max' || data.minimaxVariant === 'heygen';
  if (isFalOrHeyGen && isRef2Vid && !referenceImages?.length)
    throw new Error('At least one reference image is required for img2vid:ref2vid');

  if (data.minimaxVariant === 'max') {
    const shared = {
      engine: 'minimax-h3-max' as const,
      prompt,
      model: data.turbo ? ('turbo' as const) : ('max' as const),
      duration: data.duration,
      resolution: data.resolution,
      seed: data.seed,
    };
    if (isRef2Vid) {
      return [
        {
          $type: 'videoGen',
          input: removeEmpty<MiniMaxH3MaxReferenceToVideoInput>({
            ...shared,
            operation: 'referenceToVideo',
            aspectRatio: data.aspectRatio
              ?.value as MiniMaxH3MaxReferenceToVideoInput['aspectRatio'],
            referenceImages,
          }),
        },
      ];
    }
    if (firstFrameImage) {
      return [
        {
          $type: 'videoGen',
          input: removeEmpty<MiniMaxH3MaxImageToVideoInput>({
            ...shared,
            operation: 'imageToVideo',
            firstFrameImage,
            lastFrameImage,
          }),
        },
      ];
    }
    return [
      {
        $type: 'videoGen',
        input: removeEmpty<MiniMaxH3MaxTextToVideoInput>({
          ...shared,
          operation: 'textToVideo',
          aspectRatio: data.aspectRatio?.value as MiniMaxH3MaxTextToVideoInput['aspectRatio'],
        }),
      },
    ];
  }

  if (data.minimaxVariant === 'heygen') {
    return [
      {
        $type: 'videoGen',
        input: removeEmpty<HeyGenVideoGenInput>({
          engine: 'heygen',
          operation: isRef2Vid
            ? 'referenceToVideo'
            : firstFrameImage
            ? 'imageToVideo'
            : 'textToVideo',
          prompt,
          duration: data.duration,
          resolution: data.resolution,
          // required by the schema; ignored for imageToVideo, which has no ratio field
          aspectRatio: (data.aspectRatio?.value ??
            MINIMAX_DEFAULT_ASPECT_RATIO) as HeyGenVideoGenInput['aspectRatio'],
          seed: data.seed,
          firstFrameImage,
          referenceImages,
        }),
      },
    ];
  }

  return [
    {
      $type: 'videoGen',
      input: removeEmpty<MiniMaxH3VideoGenInput>({
        engine: 'minimax-h3',
        prompt,
        aspectRatio: firstFrameImage
          ? 'adaptive'
          : (data.aspectRatio?.value as MiniMaxH3VideoGenInput['aspectRatio']),
        duration: data.duration,
        model: data.mode,
        resolution: data.resolution as MiniMaxH3VideoGenInput['resolution'],
        firstFrameImage,
        lastFrameImage,
        referenceImages,
      }),
    },
  ];
});
