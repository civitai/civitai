import { existsSync } from 'node:fs';
import { baseModelKeys } from '@civitai/shared/basemodel2';
import { describe, expect, it } from 'vitest';
import { hasUseLimits, quantLicense } from '~/components/QuantStudio/quant-license';

describe('quantLicense', () => {
  // Every quant download must link its license (civitai/civitai#13085). These three have none to link.
  // A new base model listed here needs a license with a url in the catalogue.
  it('links the license of every base model that has one', () => {
    const noLicense = new Set(['ODOR', 'Other', 'Upscaler']);
    expect(baseModelKeys.filter((key) => !noLicense.has(key) && !quantLicense(key))).toEqual([]);
  });

  it('offers our copy of the Z-Image license, and the file is there', () => {
    for (const key of ['ZImageBase', 'ZImageTurbo'])
      expect(existsSync(`public${quantLicense(key)?.filePath}`)).toBe(true);
    expect(quantLicense('SDXL 1.0')?.filePath).toBeUndefined();
  });

  it('has nothing to link without a base model', () => {
    expect(quantLicense(null)).toBeNull();
  });
});

// SD 1.x and SDXL family licenses set use limits, so converting asks to accept them (civitai/civitai#13085).
it.each([
  ['SD 1.5', true],
  ['SDXL 1.0', true],
  ['Pony', true],
  ['Illustrious', true],
  ['NoobAI', true],
  ['Flux.1 D', false],
  ['ZImageTurbo', false],
  [null, false],
])('hasUseLimits(%s) is %s', (baseModel, expected) => {
  expect(hasUseLimits(baseModel)).toBe(expected);
});
