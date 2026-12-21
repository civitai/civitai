import { describe, expect, it } from 'vitest';
import {
  baseModelLineages,
  resolvePreferredBaseModels,
} from '~/shared/constants/base-model-lineages';
import {
  baseModelRecords,
  ecosystemByKey,
  ecosystems,
} from '~/shared/constants/basemodel.constants';

const names = (key: string) => resolvePreferredBaseModels([key]).baseModels;

describe('base-model lineages', () => {
  it('Flux covers every Flux ecosystem, including the Flux.2 Klein children', () => {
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

  it('a family lineage takes every ecosystem in that family, so a new one needs no edit', () => {
    const flux = baseModelLineages.find((l) => l.key === 'flux');
    const inFamily = ecosystems.filter((e) => e.familyId === 1).map((e) => e.key);
    expect(inFamily.length).toBeGreaterThan(1);
    expect(flux?.ecosystems.map((e) => e.key).sort()).toEqual(inFamily.sort());
  });

  it('an ecosystem no lineage claims is offered on its own', () => {
    expect(names('eco:Chroma')).toEqual(['Chroma']);
  });

  it('every base model is in exactly one lineage', () => {
    const seen = baseModelLineages.flatMap((l) => l.baseModels);
    expect(new Set(seen).size).toBe(seen.length);
    const withEcosystem = baseModelRecords.filter((m) =>
      [...ecosystemByKey.values()].some((e) => e.id === m.ecosystemId)
    );
    expect(seen.length).toBe(withEcosystem.length);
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
