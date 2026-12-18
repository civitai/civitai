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
const BRIA_VERSION = 3518863;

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

async function hiresUpscalerInput(
  source: { width: number; height: number },
  upscalerId = RELAYVSR_VERSION
) {
  const steps = await createStableDiffusionInput(
    {
      ecosystem: 'SDXL',
      workflow: 'img2img:hires-fix',
      model: { id: 1 },
      upscaler: { id: upscalerId },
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

// Before swapping "relayvsr" for the version's AIR, check with the orchestrator owners: the worker
// loads an AIR as a plain upscale model, which RelayVSR is not.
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

  it('standalone: a Bria Upscale Exact pick sends model "bria-upscale-exact"', () => {
    expect(standaloneUpscalerInput(BRIA_VERSION)).toMatchObject({ model: 'bria-upscale-exact' });
  });

  it('standalone: falls back to Remacri for a RelayVSR source over 2048x2048 pixels', () => {
    expect(standaloneUpscalerInput(RELAYVSR_VERSION, { width: 2048, height: 2048 })).toMatchObject({
      model: 'relayvsr',
    });
    expect(standaloneUpscalerInput(RELAYVSR_VERSION, { width: 2049, height: 2048 })).toMatchObject({
      model: OFFICIAL_REMACRI_AIR,
    });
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

function parseUpscaler(
  workflow: string,
  upscalerId?: number,
  size = { width: 1024, height: 1024 }
) {
  const images = workflow.startsWith('img2img')
    ? [{ url: 'https://example.test/a.png', ...size }]
    : undefined;
  const result = generationHub.parse(
    {
      workflow,
      ecosystem: 'SDXL',
      model: { id: 1 },
      prompt: 'a cat',
      images,
      ...(upscalerId && { upscaler: { id: upscalerId, model: { type: 'Upscaler' } } }),
    },
    EXT
  );
  if (!result.success) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
  return (result.data as { upscaler?: { id: number } }).upscaler;
}

describe('Hi-res Fix offers an upscaler picker', () => {
  it('defaults the picker to RelayVSR, and only on the hires workflows', () => {
    expect(parseUpscaler('txt2img:hires-fix')?.id).toBe(RELAYVSR_VERSION);
    expect(parseUpscaler('img2img:hires-fix')?.id).toBe(RELAYVSR_VERSION);
    expect(parseUpscaler('txt2img')).toBeUndefined();
    expect(parseUpscaler('img2img')).toBeUndefined();
  });

  it('keeps an upscaler pick its limits allow, and puts one they refuse back to RelayVSR', () => {
    expect(parseUpscaler('txt2img:hires-fix', BRIA_VERSION)?.id).toBe(BRIA_VERSION);
    expect(parseUpscaler('img2img:hires-fix', BRIA_VERSION)?.id).toBe(BRIA_VERSION);
    const overPixelLimit = { width: 2049, height: 2048 };
    expect(parseUpscaler('img2img:hires-fix', BRIA_VERSION, overPixelLimit)?.id).toBe(
      RELAYVSR_VERSION
    );
    const underMinSide = { width: 200, height: 200 };
    expect(parseUpscaler('img2img:hires-fix', BRIA_VERSION, underMinSide)?.id).toBe(
      RELAYVSR_VERSION
    );
  });

  it('sends the AIR of any other pick, Remacri included', async () => {
    expect(
      await hiresUpscalerInput({ width: 1024, height: 1024 }, OFFICIAL_REMACRI_VERSION)
    ).toMatchObject({ model: OFFICIAL_REMACRI_AIR });
    expect(await hiresUpscalerInput({ width: 1024, height: 1024 }, 42)).toMatchObject({
      model: 'urn:air:test:42',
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
