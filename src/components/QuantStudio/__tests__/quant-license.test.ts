import { existsSync } from 'node:fs';
import { baseModelKeys } from '@civitai/shared/basemodel2';
import { describe, expect, it } from 'vitest';
import { hasUseLimits, quantLicense } from '~/components/QuantStudio/quant-license';

describe('quantLicense', () => {
  it('links the license of every base model that names one', () => {
    const unlinked = baseModelKeys.filter((key) => !quantLicense(key));
    expect(unlinked.sort()).toEqual(['ODOR', 'Other', 'Upscaler']);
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
