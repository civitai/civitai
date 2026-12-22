import { describe, expect, it } from 'vitest';
import { generationHub } from '../hub.graph';
import type { GenerationCtx } from '~/shared/generation/context';

const EXT: GenerationCtx = {
  limits: { maxQuantity: 4, maxResources: 9, vidQuantity: 4 },
  user: { isMember: true, tier: 'gold' },
  flags: {},
  gateRules: [],
};

const targets = (upscaleSelection: unknown, width = 1000, height = 750) => {
  const result = generationHub.parse(
    {
      workflow: 'img2img:upscale',
      images: [{ url: 'https://example.com/a.png', width, height }],
      upscaleSelection,
    },
    EXT
  );
  if (!result.success) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
  return (result.data as { targetDimensions: unknown[] }).targetDimensions;
};

describe('image upscale target size', () => {
  it('a resolution preset scales the long side to it', () => {
    expect(targets({ type: 'resolution', resolution: 2000 })).toEqual([
      { width: 2000, height: 1500, effectiveMultiplier: 2 },
    ]);
  });

  it('a multiplier shows source × multiplier, an exact .5 rounded to even as the orchestrator does', () => {
    expect(targets({ type: 'multiplier', multiplier: 1.5 }, 833, 1217)).toEqual([
      { width: 1250, height: 1826, effectiveMultiplier: 1.5 },
    ]);
    expect(targets({ type: 'multiplier', multiplier: 1.5 }, 835, 1219)).toEqual([
      { width: 1252, height: 1828, effectiveMultiplier: 1.5 },
    ]);
  });
});

describe('image upscale with RelayVSR', () => {
  const RELAYVSR_VERSION = 3506190;
  const REMACRI_VERSION = 3432055;
  const parse = (upscalerId: number, width: number, height: number) => {
    const result = generationHub.parse(
      {
        workflow: 'img2img:upscale',
        images: [{ url: 'https://example.com/a.png', width, height }],
        upscaler: { id: upscalerId, model: { type: 'Upscaler' } },
        upscaleSelection: { type: 'multiplier', multiplier: 1.5 },
      },
      EXT
    );
    if (!result.success) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
    return result.data as { targetDimensions: unknown[]; annotations: unknown[] };
  };

  it('keeps a source over 2048x2048 pixels and flags that Remacri upscales it', () => {
    expect(parse(RELAYVSR_VERSION, 2048, 2048).annotations[0]).toMatchObject({ color: 'green' });
    const over = parse(RELAYVSR_VERSION, 2049, 2048);
    expect(over.targetDimensions[0]).not.toBeNull();
    expect(over.annotations[0]).toMatchObject({
      color: 'yellow',
      tooltip: expect.stringMatching(/Remacri/),
    });
  });

  it('flags nothing for other upscalers', () => {
    expect(parse(REMACRI_VERSION, 2049, 2048).annotations[0]).toMatchObject({ color: 'green' });
  });
});

describe('image upscale with Bria Upscale Exact', () => {
  const BRIA_VERSION = 3518863;
  const parse = (width: number, height: number, upscaleSelection: unknown) => {
    const result = generationHub.parse(
      {
        workflow: 'img2img:upscale',
        images: [{ url: 'https://example.com/a.png', width, height }],
        upscaler: { id: BRIA_VERSION, model: { type: 'Upscaler' } },
        upscaleSelection,
      },
      EXT
    );
    if (!result.success) throw new Error(`parse failed: ${JSON.stringify(result.errors)}`);
    return result.data as { targetDimensions: unknown[]; annotations: unknown[] };
  };
  const x15 = { type: 'multiplier', multiplier: 1.5 };
  const to4k = { type: 'resolution', resolution: 3840 };

  it.each([
    ['the smallest side', 256, 2048, x15],
    ['the largest area', 2048, 2048, x15],
    ['exactly x4', 960, 960, to4k],
  ])('upscales %s it accepts', (_, width, height, selection) => {
    const data = parse(width, height, selection);
    expect(data.targetDimensions[0]).not.toBeNull();
    expect(data.annotations[0]).toMatchObject({ color: 'green' });
  });

  it.each([
    ['a side under 256px', 255, 1024, x15, /256px/],
    ['an area over 2048x2048', 2049, 2048, x15, /2048x2048/],
    ['an aspect ratio over 8:1', 2304, 256, x15, /8:1/],
  ])('leaves out %s and says why', (_, width, height, selection, reason) => {
    const data = parse(width, height, selection);
    expect(data.targetDimensions[0]).toBeNull();
    expect(data.annotations[0]).toMatchObject({
      color: 'red',
      tooltip: expect.stringMatching(reason),
    });
  });

  it('offers no size it would scale past x4, and moves a request off one', () => {
    const store = generationHub.createStore({ ext: EXT });
    store.set({
      workflow: 'img2img:upscale',
      images: [{ url: 'https://example.com/a.png', width: 959, height: 959 }],
      upscaler: { id: BRIA_VERSION, model: { type: 'Upscaler' } },
    });
    const meta = store.getField('upscaleSelection')?.meta as {
      resolutionOptions: { resolution: number; disabled: boolean }[];
    };
    expect(meta.resolutionOptions.find((o) => o.resolution === 3840)?.disabled).toBe(true);
    expect(parse(960, 960, to4k).targetDimensions[0]).not.toBeNull();
    expect(parse(959, 959, to4k).targetDimensions[0]).toMatchObject({ effectiveMultiplier: 1.5 });
  });
});

describe('the upscaler quick options, standalone and in Hi-res Fix (#12709)', () => {
  const REMACRI_VERSION = 3432055;
  const RELAYVSR_VERSION = 3506190;
  const BRIA_VERSION = 3518863;
  const gateBria = [
    {
      availableTo: 'moderators',
      presentation: 'hidden',
      message: null,
      ecosystems: [],
      workflows: [],
      modelVersionIds: [BRIA_VERSION],
    },
  ] as never;
  const upscalerMeta = (workflow: string, gateRules: GenerationCtx['gateRules']) => {
    const store = generationHub.createStore({ ext: { ...EXT, gateRules } });
    store.set(
      (workflow.endsWith(':hires-fix') ? { workflow, ecosystem: 'SDXL' } : { workflow }) as never
    );
    return store.getField('upscaler')?.meta as {
      options: { excludeIds: number[] };
      versions?: { options: { value: number }[] };
    };
  };

  it.each(['img2img:upscale', 'txt2img:hires-fix'])(
    '%s offers Remacri, RelayVSR and Bria, and leaves a gated one out of both pickers',
    (workflow) => {
      const open = upscalerMeta(workflow, []);
      expect(open.versions?.options.map((o) => o.value)).toEqual([
        REMACRI_VERSION,
        RELAYVSR_VERSION,
        BRIA_VERSION,
      ]);
      expect(open.options.excludeIds).not.toContain(BRIA_VERSION);

      const gated = upscalerMeta(workflow, gateBria);
      expect(gated.versions?.options.map((o) => o.value)).toEqual([
        REMACRI_VERSION,
        RELAYVSR_VERSION,
      ]);
      expect(gated.options.excludeIds).toContain(BRIA_VERSION);
    }
  );
});
