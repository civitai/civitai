import { describe, expect, it } from 'vitest';
import { ECO, ecosystemSettings } from '~/shared/constants/basemodel.constants';
import { createVideoEnhancementStep } from '~/server/orchestrator/video-enhancement/video-enhancement';
import { createStableDiffusionInput } from '~/server/services/orchestrator/form-graph/stable-diffusion.handler';

// The default upscaler must be the CivitaiOfficial copy of Remacri: the community upload it replaced
// charged its uploader's per-image fee on every upscale that left the picker at its default.
const OFFICIAL_REMACRI_AIR = 'urn:air:other:upscaler:civitai:3022421@3432055';

describe('default upscaler', () => {
  it('is what video enhancement upscales with', async () => {
    const step = await createVideoEnhancementStep({
      sourceUrl: 'https://example.test/video.mp4',
      width: 1920,
      height: 1080,
      params: {},
    } as Parameters<typeof createVideoEnhancementStep>[0]);
    expect(step.input.upscaler?.model).toBe(OFFICIAL_REMACRI_AIR);
  });

  it('is what SD hires fix upscales with', async () => {
    const steps = await createStableDiffusionInput(
      {
        ecosystem: 'SDXL',
        workflow: 'img2img:hires-fix',
        model: { id: 1 },
        prompt: 'a cat',
        images: [{ url: 'https://example.test/a.png', width: 1024, height: 1024 }],
        upscaleWidth: 1536,
        upscaleHeight: 1536,
      } as Parameters<typeof createStableDiffusionInput>[0],
      {
        airs: { getOrThrow: (id: number) => `urn:air:test:${id}` },
        user: { id: 1, isModerator: false, isMember: false },
        baseStepIndex: 0,
      } as Parameters<typeof createStableDiffusionInput>[1]
    );
    const upscaler = steps.find((step) => step.$type === 'imageUpscaler');
    expect((upscaler?.input as { model?: string }).model).toBe(OFFICIAL_REMACRI_AIR);
  });

  it('is the default model of the upscaler ecosystem', () => {
    const settings = ecosystemSettings.find((s) => s.ecosystemId === ECO.Other);
    expect(settings?.defaults?.model?.id).toBe(3432055);
  });
});
