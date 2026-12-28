import { describe, expect, it } from 'vitest';
import {
  baseModelKeys,
  baseModelsOfEcosystem,
  getLegacyEcosystemKey,
  getSurfaceBaseModels,
  getSurfaceFor,
  getSurfaceGeneratingBaseModels,
  getSurfaces,
  isSupported,
  legacyEcosystemKeys,
  resolveBaseModel,
} from '..';

describe('saved params', () => {
  // Old params, presets and image metadata carry these keys.
  it('every old ecosystem key resolves to a base model on the surface of the base models it named', () => {
    const wrong = legacyEcosystemKeys.flatMap((legacy) => {
      const surfaces = new Set(
        baseModelKeys
          .filter((k) => getLegacyEcosystemKey(k) === legacy)
          .map((k) => getSurfaceFor(k)?.key)
      );
      const resolved = resolveBaseModel(legacy);
      return resolved && surfaces.has(getSurfaceFor(resolved)?.key)
        ? []
        : [`${legacy} -> ${resolved}`];
    });
    expect(wrong).toEqual([]);
  });

  it('a base model key is itself, and a surface key its default base model', () => {
    expect(resolveBaseModel('Flux.2 Klein 4B')).toBe('Flux.2 Klein 4B');
    expect(resolveBaseModel('SDXL')).toBe('SDXL 1.0');
    expect(resolveBaseModel('WanVideo-25-I2V')).toBe('Wan Video 2.5 I2V');
    expect(resolveBaseModel('Flux2Klein_4B')).toBe('Flux.2 Klein 4B');
    expect(resolveBaseModel('No Such Key')).toBeUndefined();
  });

  it("a split family's old key is its own base model, not the surface default", () => {
    expect(resolveBaseModel('WanVideo-25-T2V')).toBe('Wan Video 2.5 T2V');
    expect(resolveBaseModel('WanVideo14B_I2V_480p')).toBe('Wan Video 14B i2v 480p');
    expect(resolveBaseModel('LTXV25')).toBe('LTXV 2.5');
    expect(resolveBaseModel('ZImageBase')).toBe('ZImageBase');
  });

  // The picker hands over a surface key; `LTXV` is also an older base model that doesn't generate.
  it('a surface key is its default even where a base model shares the key', () => {
    expect(resolveBaseModel('LTXV')).toBe('LTXV 2.3');
  });

  // A stored gate rule on one split-family key must not gate that key's siblings.
  it("an old surface key names the surface's base models that have no key of their own", () => {
    expect(baseModelsOfEcosystem('Flux2Klein_9B')).toEqual(['Flux.2 Klein 9B']);
    expect(baseModelsOfEcosystem('WanVideo')).not.toContain('Wan Video 2.5 T2V');
    expect(baseModelsOfEcosystem('SDXL')).toContain('SDXL Lightning');
  });
});

describe('generating base models of a surface', () => {
  // A switched-off generation row still has settings; counting it would leave a surface open,
  // and land a pick, on a base model that doesn't generate.
  it('leaves out a base model whose generation is switched off', () => {
    expect(getSurfaceBaseModels('Ideogram')).toContain('Ideogram 4.0');
    expect(getSurfaceGeneratingBaseModels('Ideogram')).not.toContain('Ideogram 4.0');
    const wrong = getSurfaces()
      .flatMap((s) => getSurfaceGeneratingBaseModels(s.key))
      .filter((b) => !isSupported(b, 'generation'));
    expect(wrong).toEqual([]);
  });
});

describe('surfaces by output type', () => {
  it('a surface listing image and video shows under both', () => {
    const grok = getSurfaceFor('Grok')!;
    for (const outputType of ['image', 'video'] as const)
      expect(getSurfaces({ outputType }).map((e) => e.key)).toContain(grok.key);
  });

  it('a 3D surface shows under model3d, not image', () => {
    const tripo = getSurfaceFor('Tripo')!;
    expect(getSurfaces({ outputType: 'model3d' }).map((e) => e.key)).toContain(tripo.key);
    expect(getSurfaces({ outputType: 'image' }).map((e) => e.key)).not.toContain(tripo.key);
  });
});
