/**
 * Qwen family handler for the form-graph lane — three engines by ecosystem:
 * Qwen (comfy 20b, versioned), Qwen2 (fal), Qwen3 (v3.0 on the DashScope qwen api, v3.5 on fal).
 */

import type {
  Qwen2CreateFalImageGenInput,
  Qwen2EditFalImageGenInput,
  QwenApiCreateImageGenInput,
  QwenApiEditImageGenInput,
  QwenImage35CreateFalImageGenInput,
  QwenImage35EditFalImageGenInput,
} from '@civitai/orchestration-client';
import type {
  ImageGenStepTemplateWritable,
  ComfyQwen21CreateImageGenInput,
  ComfyQwen21EditImageGenInputWritable,
  ComfyQwen21TurboCreateImageGenInput,
  ComfyQwen21TurboEditImageGenInputWritable,
  ComfyQwen20bCreateImageGenInput,
  ComfyQwen20bEditImageGenInput,
} from '@civitai/orchestration-client';
import { isQwen35 } from '~/shared/form-graph/generation/image/qwen.graph';
import { removeEmpty } from '~/utils/object-helpers';
import { defineHandler } from '../handlers/handler-factory';
import { resourcesToLoras } from './types';
import type { SurfaceData } from './types';

type Txt2ImgVersion = '2509' | '2512';
type Img2ImgVersion = '2509' | '2511';
const qwenModelVersionMap = new Map<
  number,
  { process: 'txt2img' | 'img2img'; version: Txt2ImgVersion | Img2ImgVersion }
>([
  [2110043, { process: 'txt2img', version: '2509' }],
  [2552908, { process: 'txt2img', version: '2512' }],
  [2133258, { process: 'img2img', version: '2509' }],
  [2558804, { process: 'img2img', version: '2511' }],
]);

const imageSizeMap: Record<string, Qwen2CreateFalImageGenInput['imageSize']> = {
  '1:1': 'square_hd',
  '4:3': 'landscape_4_3',
  '3:4': 'portrait_4_3',
  '16:9': 'landscape_16_9',
  '9:16': 'portrait_16_9',
};

const QWEN3_MODEL: QwenApiCreateImageGenInput['model'] = '3.0-pro';

export const createQwenInput = defineHandler<
  SurfaceData<'Qwen' | 'Qwen2' | 'Qwen21' | 'Qwen3'>,
  [ImageGenStepTemplateWritable]
>((data, ctx) => {
  const isTxt2Img = (data.workflow ?? '').startsWith('txt');
  const quantity = data.quantity ?? 1;

  if (data.surface === 'Qwen21') {
    const loras: Record<string, number> = {};
    for (const resource of data.resources ?? []) {
      loras[ctx.airs.getOrThrow(resource.id)] = resource.strength ?? 1;
    }
    const shared = {
      engine: 'comfy' as const,
      ecosystem: 'qwen' as const,
      diffusionModel: data.model ? ctx.airs.getOrThrow(data.model.id) : undefined,
      prompt: data.prompt,
      negativePrompt: data.negativePrompt,
      cfgScale: data.cfgScale,
      sampler: 'euler' as const,
      quantity,
      seed: data.seed,
      loras: Object.keys(loras).length ? loras : undefined,
      outputFormat: data.outputFormat,
    };
    const images = data.images?.map((image) => image.url) ?? [];
    const resolution = data.resolution === '2K' ? 2048 : 1024;
    if (data.qwen21Mode === 'turbo') {
      const turbo = { ...shared, model: '2.1-turbo' as const };
      if (isTxt2Img) {
        if (!data.aspectRatio) throw new Error('Aspect ratio is required');
        const input = {
          ...turbo,
          operation: 'createImage',
          width: data.aspectRatio.width,
          height: data.aspectRatio.height,
        } satisfies ComfyQwen21TurboCreateImageGenInput;
        return [{ $type: 'imageGen', input: removeEmpty(input) }];
      }
      const input = {
        ...turbo,
        operation: 'editImage',
        resolution,
        images,
      } satisfies ComfyQwen21TurboEditImageGenInputWritable;
      return [{ $type: 'imageGen', input: removeEmpty(input) }];
    }
    const baseInput = {
      ...shared,
      model: '2.1' as const,
      steps: data.steps,
      scheduler: 'simple' as const,
    };
    if (isTxt2Img) {
      if (!data.aspectRatio) throw new Error('Aspect ratio is required');
      const input = {
        ...baseInput,
        operation: 'createImage',
        width: data.aspectRatio.width,
        height: data.aspectRatio.height,
      } satisfies ComfyQwen21CreateImageGenInput;
      return [{ $type: 'imageGen', input: removeEmpty(input) }];
    }
    const input = {
      ...baseInput,
      operation: 'editImage',
      resolution,
      images,
    } satisfies ComfyQwen21EditImageGenInputWritable;
    return [{ $type: 'imageGen', input: removeEmpty(input) }];
  }

  if (data.surface === 'Qwen3' && isQwen35(data.model?.id)) {
    if (!data.aspectRatio) throw new Error('Aspect ratio is required');
    const input = {
      engine: 'fal' as const,
      model: 'qwenImage35' as const,
      prompt: data.prompt,
      width: data.aspectRatio.width,
      height: data.aspectRatio.height,
      enhancePrompt: 'enablePromptExpansion' in data ? data.enablePromptExpansion : undefined,
      background: 'transparent' in data && data.transparent ? ('transparent' as const) : undefined,
      outputFormat: data.outputFormat,
      quantity,
      seed: data.seed,
    };
    return [
      {
        $type: 'imageGen',
        input: removeEmpty(
          isTxt2Img
            ? ({ ...input, operation: 'createImage' } satisfies QwenImage35CreateFalImageGenInput)
            : ({
                ...input,
                operation: 'editImage',
                images: data.images?.map((x) => x.url) ?? [],
              } satisfies QwenImage35EditFalImageGenInput)
        ),
      },
    ];
  }

  if (data.surface === 'Qwen3') {
    const baseInput = {
      engine: 'qwen' as const,
      prompt: data.prompt,
      negativePrompt: data.negativePrompt,
      width: data.aspectRatio?.width,
      height: data.aspectRatio?.height,
      enhancePrompt: 'enablePromptExpansion' in data ? data.enablePromptExpansion : undefined,
      quantity,
      seed: data.seed,
    };

    return [
      {
        $type: 'imageGen',
        input: removeEmpty(
          isTxt2Img
            ? { ...baseInput, model: QWEN3_MODEL, operation: 'createImage' }
            : {
                ...baseInput,
                model: QWEN3_MODEL,
                operation: 'editImage',
                images: data.images?.map((x) => x.url) ?? [],
              }
        ) as QwenApiCreateImageGenInput | QwenApiEditImageGenInput,
      },
    ];
  }

  if (data.surface === 'Qwen2') {
    const imageSize = data.aspectRatio?.value ? imageSizeMap[data.aspectRatio.value] : undefined;

    const baseInput = {
      engine: 'fal' as const,
      model: 'qwen2' as const,
      prompt: data.prompt,
      negativePrompt: data.negativePrompt,
      imageSize,
      quantity,
      seed: data.seed,
    };

    return [
      {
        $type: 'imageGen',
        input: removeEmpty(
          isTxt2Img
            ? { ...baseInput, operation: 'createImage' }
            : {
                ...baseInput,
                operation: 'editImage',
                images: data.images?.map((x) => x.url) ?? [],
              }
        ) as Qwen2CreateFalImageGenInput | Qwen2EditFalImageGenInput,
      },
    ];
  }

  let process: 'txt2img' | 'img2img' = 'txt2img';
  let version: Txt2ImgVersion | Img2ImgVersion = '2512';
  if (data.model) {
    const match = qwenModelVersionMap.get(data.model.id);
    if (match) {
      process = match.process;
      version = match.version;
    }
  }

  const qwen1Data = 'resources' in data ? data : undefined;
  const loras = resourcesToLoras(qwen1Data?.resources, ctx.airs);

  const baseInput = {
    engine: 'comfy',
    ecosystem: 'qwen',
    model: '20b' as const,
    version,
    prompt: data.prompt,
    negativePrompt: data.negativePrompt,
    width: data.aspectRatio?.width,
    height: data.aspectRatio?.height,
    cfgScale: qwen1Data?.cfgScale,
    steps: qwen1Data?.steps,
    quantity,
    seed: data.seed,
    loras,
  };

  return [
    {
      $type: 'imageGen',
      input: removeEmpty(
        process === 'txt2img'
          ? { ...baseInput, operation: 'createImage' }
          : {
              ...baseInput,
              operation: 'editImage',
              images: data.images?.map((x) => x.url) ?? [],
            }
      ) as ComfyQwen20bCreateImageGenInput | ComfyQwen20bEditImageGenInput,
    },
  ];
});
