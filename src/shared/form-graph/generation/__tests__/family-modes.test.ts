import { describe, expect, it } from 'vitest';
import { getSurfaceBaseModels } from '@civitai/shared/basemodel2';
import { flux2KleinModeOf } from '~/shared/form-graph/generation/image/flux2-klein.graph';
import { zImageModeOf } from '~/shared/form-graph/generation/image/zimage.graph';

// The mode functions throw on a base model they don't know, so a base model added to the surface
// in data.ts without a mode would break the generator for it.
describe('every base model on a mode-keyed surface has a mode', () => {
  it.each([
    ['ZImage', zImageModeOf],
    ['Flux2Klein', flux2KleinModeOf],
  ] as const)('%s', (surface, modeOf) => {
    const baseModels = getSurfaceBaseModels(surface);
    expect(baseModels.length).toBeGreaterThan(1);
    for (const baseModel of baseModels) expect(() => modeOf(baseModel)).not.toThrow();
  });
});
