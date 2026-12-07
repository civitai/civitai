import { describe, expect, it } from 'vitest';
import type { GenerationCtx } from '~/shared/generation/context';
import { ECO, ecosystemSettings } from '~/shared/constants/basemodel.constants';
import { generationHub } from '~/shared/form-graph/generation/hub.graph';
import { createVideoEnhancementStep } from '~/server/orchestrator/video-enhancement/video-enhancement';
import { createStableDiffusionInput } from '~/server/services/orchestrator/form-graph/stable-diffusion.handler';
import { createImageUpscaleSteps } from '~/server/services/orchestrator/orchestration-new.service';
import type { LooseGenerationData } from '~/server/services/orchestrator/form-graph/types';

// CivitaiOfficial's copy of Remacri: the community upload it replaced charged its uploader's
// per-image fee on every upscale that left the picker at its default.
const OFFICIAL_REMACRI_VERSION = 3432055;
const OFFICIAL_REMACRI_AIR = 'urn:air:other:upscaler:civitai:3022421@3432055';
const RELAYVSR_VERSION = 3506190;
const RELAYVSR_AIR = 'urn:air:other:diffusionmodel:civitai:3076433@3506190';

const airs = {
  getOrThrow: (id: number) =>
    ({ [OFFICIAL_REMACRI_VERSION]: OFFICIAL_REMACRI_AIR, [RELAYVSR_VERSION]: RELAYVSR_AIR }[id] ??
    `urn:air:test:${id}`),
};

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

async function hiresUpscalerInput(source: { width: number; height: number }) {
  const steps = await createStableDiffusionInput(
    {
      ecosystem: 'SDXL',
      workflow: 'img2img:hires-fix',
      model: { id: 1 },
      prompt: 'a cat',
      images: [{ url: 'https://example.test/a.png', ...source }],
      upscaleWidth: Math.round(source.width * 1.5),
      upscaleHeight: Math.round(source.height * 1.5),
    } as Parameters<typeof createStableDiffusionInput>[0],
    {
      airs,
      user: { id: 1, isModerator: false, isMember: false },
      baseStepIndex: 0,
    } as Parameters<typeof createStableDiffusionInput>[1]
  );
  return steps.find((step) => step.$type === 'imageUpscaler')?.input;
}

function standaloneUpscalerInput(upscalerId: number, source = { width: 1024, height: 1024 }) {
  const [step] = createImageUpscaleSteps(
    {
      workflow: 'img2img:upscale',
      upscaler: { id: upscalerId },
      images: [{ url: 'https://example.test/a.png', ...source }],
      targetDimensions: [
        { width: source.width * 1.5, height: source.height * 1.5, effectiveMultiplier: 1.5 },
      ],
    } as unknown as LooseGenerationData,
    { airs } as Parameters<typeof createImageUpscaleSteps>[1]
  );
  return step.input;
}

// RelayVSR is sent as the orchestrator's model name "relayvsr" on the comfy engine, the input staff
// warm runs proved clean. Before swapping the name for the version's AIR, check with the
// orchestrator owners.
describe('RelayVSR is the default image upscaler', () => {
  it('is what the standalone upscaler picks when the user picks nothing', () => {
    const result = generationHub.parse(
      {
        workflow: 'img2img:upscale',
        images: [{ url: 'https://example.test/a.png', width: 1024, height: 1024 }],
      },
      EXT
    );
    if (!result.success) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
    expect((result.data as { upscaler?: { id: number } }).upscaler?.id).toBe(RELAYVSR_VERSION);
  });

  it('standalone: a RelayVSR pick sends model "relayvsr"; a Remacri pick still sends its AIR', () => {
    expect(standaloneUpscalerInput(RELAYVSR_VERSION)).toEqual({
      engine: 'comfy',
      image: 'https://example.test/a.png',
      model: 'relayvsr',
      scale: 1.5,
    });
    expect(standaloneUpscalerInput(OFFICIAL_REMACRI_VERSION)).toEqual({
      engine: 'comfy',
      image: 'https://example.test/a.png',
      model: OFFICIAL_REMACRI_AIR,
      scale: 1.5,
    });
  });

  it('standalone: refuses a RelayVSR source over 2048x2048 pixels, which the orchestrator rejects', () => {
    expect(standaloneUpscalerInput(RELAYVSR_VERSION, { width: 2048, height: 2048 })).toMatchObject({
      model: 'relayvsr',
    });
    expect(() => standaloneUpscalerInput(RELAYVSR_VERSION, { width: 2049, height: 2048 })).toThrow(
      /too large for RelayVSR/
    );
    expect(
      standaloneUpscalerInput(OFFICIAL_REMACRI_VERSION, { width: 2049, height: 2048 })
    ).toMatchObject({ model: OFFICIAL_REMACRI_AIR });
  });

  it('SD hires fix upscales with RelayVSR', async () => {
    expect(await hiresUpscalerInput({ width: 1024, height: 1024 })).toEqual({
      engine: 'comfy',
      image: 'https://example.test/a.png',
      model: 'relayvsr',
      scale: 1.5,
      outputFormat: expect.any(String),
    });
  });

  it('SD hires fix falls back to Remacri for a source over 2048x2048 pixels', async () => {
    expect(await hiresUpscalerInput({ width: 2048, height: 2048 })).toMatchObject({
      model: 'relayvsr',
    });
    expect(await hiresUpscalerInput({ width: 2049, height: 2048 })).toMatchObject({
      model: OFFICIAL_REMACRI_AIR,
    });
  });
});

describe('Remacri stays the default upscaler elsewhere', () => {
  it('is what video enhancement upscales with', async () => {
    const step = await createVideoEnhancementStep({
      sourceUrl: 'https://example.test/video.mp4',
      width: 1920,
      height: 1080,
      params: {},
    } as Parameters<typeof createVideoEnhancementStep>[0]);
    expect(step.input.upscaler?.model).toBe(OFFICIAL_REMACRI_AIR);
  });

  it('is the default model of the upscaler ecosystem', () => {
    const settings = ecosystemSettings.find((s) => s.ecosystemId === ECO.Other);
    expect(settings?.defaults?.model?.id).toBe(OFFICIAL_REMACRI_VERSION);
  });
});
