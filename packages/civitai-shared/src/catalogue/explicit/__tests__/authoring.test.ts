import { describe, expect, it } from 'vitest';
import type { ModelType } from '@civitai/db-schema/enums';
import { CatalogueReader, type BaseModelRow } from '../model';
import { addLike, familyDrift, familyOf, supportLike } from '../authoring';
import { data } from '../data';

const byName = (name: string) => data.baseModel.find((b) => b.key === name)!;

describe('familyOf', () => {
  it('counts a pair as family only when it is full both ways for every shared type', () => {
    const sdxl = byName('SDXL 1.0').id;
    const lightning = byName('SDXL Lightning').id;
    expect(familyOf(data, sdxl)).toContain(lightning);
    const weakened = {
      ...data,
      fit: data.fit.map((f) =>
        f.fromBaseModelId === lightning && f.toBaseModelId === sdxl && f.modelType === 'VAE'
          ? { ...f, level: 'partial' as const }
          : f
      ),
    };
    expect(familyOf(weakened, sdxl)).not.toContain(lightning);
  });
});

describe('addLike', () => {
  const sdxl = byName('SDXL 1.0');
  const newcomer: BaseModelRow = { ...sdxl, id: 9999, key: 'SDXL New Merge', hidden: false };
  const grown = {
    ...data,
    baseModel: [...data.baseModel, newcomer],
    baseModelSupport: [...data.baseModelSupport, ...supportLike(data, newcomer.id, sdxl.id)],
    fit: [...data.fit, ...addLike(data, newcomer.id, sdxl.id)],
  };
  const reader = new CatalogueReader(grown);

  it('makes a new base model behave exactly like the one it copies, both ways', () => {
    for (const type of ['LORA', 'TextualInversion', 'VAE'] as ModelType[]) {
      const like = reader.compatibleAddons(sdxl.id, type);
      const added = reader.compatibleAddons(newcomer.id, type);
      expect(added).toEqual(like);
      for (const other of ['Pony', 'Illustrious', 'SDXL Lightning'])
        expect(reader.addonLevel(newcomer.id, byName(other).id, type)).toBe(
          reader.addonLevel(sdxl.id, byName(other).id, type)
        );
    }
    expect(familyOf(grown, newcomer.id).length).toBe(familyOf(data, sdxl.id).length + 1);
  });

  it('leaves no drift, and a missing row would be caught', () => {
    expect(familyDrift(grown)).toEqual([]);
    const missing = {
      ...grown,
      fit: grown.fit.filter(
        (f) => !(f.fromBaseModelId === newcomer.id && f.toBaseModelId === byName('Pony').id)
      ),
    };
    expect(familyDrift(missing).length).toBeGreaterThan(0);
  });
});
