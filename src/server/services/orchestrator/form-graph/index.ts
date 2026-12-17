/**
 * Step-input router: `generationHub.parse().data` in, @civitai/orchestration-client steps out.
 * An unrouted surface is a loud error rather than a silent fallthrough —
 * reaching here with one means the caller routed a family this has no handler for.
 *
 * `data.baseModel` is the WIRE value — for wan and ltx that is the derived backend
 * base model, which is exactly what the version lookup wants.
 */

import { maxRandomSeed } from '~/server/common/constants';
import type { GenerationHandlerCtx, StepInput } from '../handlers';
import { createChromaInput } from './chroma.handler';
import { createFluxInput } from './flux.handler';
import { createFluxKontextInput } from './flux-kontext.handler';
import { createFlux2Input } from './flux2.handler';
import { createFlux3Input } from './flux3.handler';
import { createFlux2KleinInput } from './flux2-klein.handler';
import { createFlux3KleinInput } from './flux3-klein.handler';
import { createMossImageInput } from './moss-image.handler';
import { createBooguInput } from './boogu.handler';
import { createKrea2Input } from './krea2.handler';
import { createKrea3Input } from './krea3.handler';
import { createMinimaxH3ImageInput } from './minimax-h3-image.handler';
import { createFibo2Input } from './fibo2.handler';
import { createPonyV7Input } from './pony-v7.handler';
import { createMingInput } from './ming.handler';
import { createMuseImageInput } from './muse-image.handler';
import { createMAIInput } from './mai.handler';
import { createErnieInput } from './ernie.handler';
import { createIdeogramInput } from './ideogram.handler';
import { createSeedreamInput } from './seedream.handler';
import { createAnimaInput } from './anima.handler';
import { createMageFlowInput } from './mage-flow.handler';
import { createHiDreamInput } from './hi-dream.handler';
import { createHiDreamO1Input } from './hi-dream-o1.handler';
import { createOpenAIInput } from './openai.handler';
import { createLensInput } from './lens.handler';
import { createQwenInput } from './qwen.handler';
import { createNanoBananaInput } from './nano-banana.handler';
import { createWanImageInput } from './wan-image.handler';
import { createGrokImageInput, createGrokVideoInput } from './grok.handler';
import { createHunyuanInput } from './hunyuan.handler';
import { createFlux3VideoInput } from './flux3-video.handler';
import { createMiniMaxInput } from './minimax.handler';
import { createHappyHorseInput } from './happy-horse.handler';
import { createHappyWanInput } from './happy-wan.handler';
import { createMuseVideoInput } from './muse-video.handler';
import { createVeo3Input } from './veo3.handler';
import { createGeminiOmniInput } from './gemini-omni.handler';
import { createViduInput } from './vidu.handler';
import { createKlingInput } from './kling.handler';
import { createAceAudioInput } from './ace.handler';
import { createMiniMaxMusicInput } from './minimax-music.handler';
import { createYuE2Input } from './yue2.handler';
import { createSoniloInput } from './sonilo.handler';
import { createSeedAudioInput } from './seed-audio.handler';
import {
  createPolyGenInput,
  createTripoInput,
  createPixal3dInput,
  createTrellis2Input,
} from './model3d.handler';
import { createLTXInput } from './ltx.handler';
import { createSeedanceInput } from './seedance.handler';
import { createStableDiffusionInput } from './stable-diffusion.handler';
import { createWanSteps } from './wan.handler';
import type { WanGenerationData } from './wan.handler';
import { createZImageInput } from './z-image.handler';
import type { SurfaceGenerationData } from './types';

export type { SurfaceGenerationData, GenerationData, LooseGenerationData } from './types';
export { createChromaInput } from './chroma.handler';
export { createFluxInput } from './flux.handler';
export { createFluxKontextInput } from './flux-kontext.handler';
export { createFlux2Input } from './flux2.handler';
export { createFlux3Input } from './flux3.handler';
export { createFlux2KleinInput } from './flux2-klein.handler';
export { createFlux3KleinInput } from './flux3-klein.handler';
export { createMossImageInput } from './moss-image.handler';
export { createBooguInput } from './boogu.handler';
export { createKrea2Input } from './krea2.handler';
export { createKrea3Input } from './krea3.handler';
export { createMinimaxH3ImageInput } from './minimax-h3-image.handler';
export { createFibo2Input } from './fibo2.handler';
export { createPonyV7Input } from './pony-v7.handler';
export { createMingInput } from './ming.handler';
export { createMuseImageInput } from './muse-image.handler';
export { createMAIInput } from './mai.handler';
export { createErnieInput } from './ernie.handler';
export { createIdeogramInput } from './ideogram.handler';
export { createSeedreamInput } from './seedream.handler';
export { createAnimaInput } from './anima.handler';
export { createMageFlowInput } from './mage-flow.handler';
export { createHiDreamInput } from './hi-dream.handler';
export { createHiDreamO1Input } from './hi-dream-o1.handler';
export { createOpenAIInput } from './openai.handler';
export { createLensInput } from './lens.handler';
export { createQwenInput } from './qwen.handler';
export { createNanoBananaInput } from './nano-banana.handler';
export { createWanImageInput } from './wan-image.handler';
export { createGrokImageInput, createGrokVideoInput } from './grok.handler';
export { createHunyuanInput } from './hunyuan.handler';
export { createFlux3VideoInput } from './flux3-video.handler';
export { createMiniMaxInput } from './minimax.handler';
export { createHappyHorseInput } from './happy-horse.handler';
export { createHappyWanInput } from './happy-wan.handler';
export { createMuseVideoInput } from './muse-video.handler';
export { createVeo3Input } from './veo3.handler';
export { createGeminiOmniInput } from './gemini-omni.handler';
export { createViduInput } from './vidu.handler';
export { createKlingInput } from './kling.handler';
export { createAceAudioInput } from './ace.handler';
export { createMiniMaxMusicInput } from './minimax-music.handler';
export { createYuE2Input } from './yue2.handler';
export { createSoniloInput } from './sonilo.handler';
export { createSeedAudioInput } from './seed-audio.handler';
export {
  createPolyGenInput,
  createTripoInput,
  createPixal3dInput,
  createTrellis2Input,
} from './model3d.handler';
export { createLTXInput } from './ltx.handler';
export { createSeedanceInput } from './seedance.handler';
export { createStableDiffusionInput } from './stable-diffusion.handler';
export { createWanSteps } from './wan.handler';
export { createZImageInput } from './z-image.handler';

export async function createFormGraphStepInput(
  data: SurfaceGenerationData,
  handlerCtx: GenerationHandlerCtx
): Promise<StepInput[]> {
  const normalizedData = withSeed(data);

  return createStep(normalizedData, handlerCtx);
}

/**
 * Fill the seed preserving the arm type. Constrained to `object`, not
 * `{ seed?: ... }` — that is a weak type, and an arm with no seed field at
 * all (Flux3Video) fails the no-common-properties rule. The extra key on such
 * an arm is inert.
 */
function withSeed<T extends object>(data: T): T {
  const seed = (data as { seed?: number }).seed;
  return { ...data, seed: seed ?? Math.floor(Math.random() * maxRandomSeed) } as T;
}

function createStep(
  data: SurfaceGenerationData,
  handlerCtx: GenerationHandlerCtx
): Promise<StepInput[]> | StepInput[] {
  switch (data.surface) {
    case 'WanVideo':
    case 'WanVideo30':
      return createWanSteps(data as WanGenerationData, handlerCtx);
    case 'SD1':
    case 'SDXL':
    case 'Pony':
    case 'Illustrious':
    case 'NoobAI':
      return createStableDiffusionInput(data, handlerCtx);

    case 'ZImage':
      return createZImageInput(data, handlerCtx);

    case 'Chroma':
      return createChromaInput(data, handlerCtx);

    case 'Flux1':
    case 'FluxKrea':
      return createFluxInput(data, handlerCtx);

    case 'Flux1Kontext':
      return createFluxKontextInput(data, handlerCtx);

    case 'Flux2':
      return createFlux2Input(data, handlerCtx);
    case 'Flux3':
      return createFlux3Input(data, handlerCtx);

    case 'Flux2Klein':
      return createFlux2KleinInput(data, handlerCtx);

    case 'Flux3Klein':
      return createFlux3KleinInput(data, handlerCtx);

    case 'MossImage':
      return createMossImageInput(data, handlerCtx);

    case 'Boogu':
      return createBooguInput(data, handlerCtx);

    case 'Krea2':
      return createKrea2Input(data, handlerCtx);
    case 'Krea3':
      return createKrea3Input(data, handlerCtx);
    case 'MiniMaxH3Image':
      return createMinimaxH3ImageInput(data, handlerCtx);
    case 'Fibo2':
      return createFibo2Input(data, handlerCtx);

    case 'PonyV7':
      return createPonyV7Input(data, handlerCtx);

    case 'Ming':
      return createMingInput(data, handlerCtx);
    case 'MuseImage':
      return createMuseImageInput(data, handlerCtx);

    case 'MAI':
      return createMAIInput(data, handlerCtx);

    case 'Ernie':
      return createErnieInput(data, handlerCtx);

    case 'Ideogram':
      return createIdeogramInput(data, handlerCtx);

    case 'Seedream':
      return createSeedreamInput(data, handlerCtx);

    case 'Anima':
      return createAnimaInput(data, handlerCtx);

    case 'MageFlow':
      return createMageFlowInput(data, handlerCtx);

    case 'HiDream':
      return createHiDreamInput(data, handlerCtx);

    case 'HiDream-O1':
      return createHiDreamO1Input(data, handlerCtx);

    case 'OpenAI':
      return createOpenAIInput(data, handlerCtx);

    case 'Lens':
      return createLensInput(data, handlerCtx);

    case 'Qwen':
    case 'Qwen2':
    case 'Qwen21':
    case 'Qwen3':
      return createQwenInput(data, handlerCtx);

    case 'NanoBanana':
      return createNanoBananaInput(data, handlerCtx);

    case 'WanImage':
      return createWanImageInput(data, handlerCtx);

    case 'Grok': {
      const isVideo =
        (data.workflow ?? '').startsWith('txt2vid') ||
        (data.workflow ?? '').startsWith('img2vid') ||
        (data.workflow ?? '').startsWith('vid2vid');
      return isVideo
        ? createGrokVideoInput(data, handlerCtx)
        : createGrokImageInput(data, handlerCtx);
    }

    case 'LTXV':
      return createLTXInput(data, handlerCtx);

    case 'Seedance':
      return createSeedanceInput(data, handlerCtx);

    case 'HyV1':
      return createHunyuanInput(data, handlerCtx);

    case 'Flux3Video':
      return createFlux3VideoInput(data, handlerCtx);

    case 'MiniMaxH3':
      return createMiniMaxInput(data, handlerCtx);

    case 'HappyHorse':
      return createHappyHorseInput(data, handlerCtx);
    case 'HappyWan':
      return createHappyWanInput(data, handlerCtx);
    case 'MuseVideo':
      return createMuseVideoInput(data, handlerCtx);

    case 'Veo3':
      return createVeo3Input(data, handlerCtx);
    case 'GeminiOmni':
      return createGeminiOmniInput(data, handlerCtx);

    case 'Vidu':
      return createViduInput(data, handlerCtx);

    case 'Kling':
      return createKlingInput(data, handlerCtx);

    case 'Ace':
      return createAceAudioInput(data, handlerCtx);

    case 'MiniMaxMusic3':
      return createMiniMaxMusicInput(data, handlerCtx);

    case 'YuE2':
      return createYuE2Input(data, handlerCtx);

    case 'Sonilo':
      return createSoniloInput(data, handlerCtx);

    case 'SeedAudio':
      return createSeedAudioInput(data, handlerCtx);

    case 'PolyGen':
      return createPolyGenInput(data, handlerCtx);

    case 'Tripo':
      return createTripoInput(data, handlerCtx);

    case 'Pixal3D':
      return createPixal3dInput(data, handlerCtx);

    case 'Trellis2':
      return createTrellis2Input(data, handlerCtx);

    default:
      throw new Error(
        `form-graph lane has no handler for surface "${(data as { surface?: string }).surface}"`
      );
  }
}
