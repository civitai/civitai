import { describe, expect, it } from 'vitest';
import { baseModelKeys, getFamilyBaseModels } from '@civitai/shared/basemodel';
import {
  baseModelLineageByKey,
  baseModelLineages,
  resolvePreferredBaseModels,
} from '~/shared/constants/base-model-lineages';

const names = (key: string) => resolvePreferredBaseModels([key]).baseModels;

describe('base-model lineages', () => {
  it('Flux covers every Flux surface, including the Flux.2 Klein builds', () => {
    expect(names('flux')).toEqual(
      expect.arrayContaining(['Flux.1 D', 'Flux.1 Krea', 'Flux.2 Klein 9B', 'Flux.3 Klein'])
    );
  });

  it('SDXL, SD 1.x, Pony, Illustrious and NoobAI are separate picks', () => {
    expect(names('sdxl')).toContain('SDXL 1.0');
    expect(names('sdxl')).not.toEqual(expect.arrayContaining(['Pony']));
    expect(names('sdxl')).not.toContain('Illustrious');
    expect(names('sdxl')).not.toContain('SD 1.5');
    expect(names('sd1')).toContain('SD 1.5');
    expect(names('pony')).toEqual(expect.arrayContaining(['Pony', 'Pony V7']));
    expect(names('illustrious')).toEqual(['Illustrious']);
  });

  it('a family lineage takes every base model in that family, so a new one needs no edit', () => {
    const inFamily = getFamilyBaseModels('family:1');
    expect(inFamily.length).toBeGreaterThan(1);
    expect(names('flux').sort()).toEqual([...inFamily].sort());
  });

  it('an ecosystem no lineage claims is offered on its own', () => {
    expect(names('eco:Chroma')).toEqual(['Chroma']);
  });

  it('a base model on no surface is offered on its own', () => {
    expect(names('eco:ACE Music v1 Flash')).toEqual(['ACE Music v1 Flash']);
  });

  // Users have saved these keys; a rename would silently drop their preference.
  it("keeps the old ecosystem keys users saved, with their surface's builds", () => {
    expect(baseModelLineageByKey.get('eco:Anima')?.baseModels).toEqual(['Anima', 'Anima Turbo']);
    expect(baseModelLineageByKey.has('eco:MossImage')).toBe(true);
    expect(baseModelLineageByKey.has('eco:Other')).toBe(true);
  });

  it('every base model is in exactly one lineage', () => {
    const seen = baseModelLineages.flatMap((l) => l.baseModels);
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...baseModelKeys].sort());
  });

  it('hidden base models stay in their lineage: models published on them before still count', () => {
    expect(names('sdxl')).toEqual(expect.arrayContaining(['SDXL 1.0 LCM', 'SDXL 0.9']));
    expect(names('sd3')).toContain('SD 3.5 Large');
  });

  it('unknown keys are skipped, labels in order', () => {
    expect(resolvePreferredBaseModels(['krea', 'retired', 'flux'])).toMatchObject({
      labels: ['Krea', 'Flux'],
    });
  });
});
