import { describe, expect, it } from 'vitest';
import { baseModelRecords } from '../basemodel.constants';
import { isQuantLicensed, quantLicense, quantNotice } from '../quant-license';

describe('quant licenses', () => {
  it('refuses base models with no license for their weights', () => {
    const refused = baseModelRecords.map((r) => r.name).filter((name) => !isQuantLicensed(name));
    expect(refused).toHaveLength(40);
    expect(refused).toEqual(
      expect.arrayContaining(['Other', 'Upscaler', 'Qwen 2.1', 'Fibo 2.0', 'Flux.3', 'Kling'])
    );
    expect(isQuantLicensed('Not A Base Model')).toBe(false);
    expect(isQuantLicensed(null)).toBe(false);
  });

  it('allows a license without a file only while files are optional', () => {
    expect(quantLicense('Flux.1 D')).toMatchObject({ file: null });
    expect(isQuantLicensed('Flux.1 D', false)).toBe(true);
    expect(isQuantLicensed('Flux.1 D', true)).toBe(false);
    expect(isQuantLicensed('ZImageTurbo', true)).toBe(true);
  });

  it('offers the Z-Image copy only with Z-Image, not with every Apache 2.0 model', () => {
    expect(quantLicense('ZImageBase')?.file).toBe('z-image-apache-2-0');
    expect(quantLicense('Chroma')).toMatchObject({ name: 'Apache 2.0', file: null });
  });

  it('writes the notice around the license link', () => {
    const notice = quantNotice('SDXL 1.0', { from: 'fp16', to: 'int8' });
    expect(`${notice?.before}${notice?.license.name}${notice?.after}`).toBe(
      'Modified by Civitai: this file was converted from the original fp16 to int8. License: CreativeML Open RAIL++-M.'
    );
    expect(notice?.filePath).toBe('/api/quant-studio/license/creativeml-open-rail-plus-plus-m');
  });
});
