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
