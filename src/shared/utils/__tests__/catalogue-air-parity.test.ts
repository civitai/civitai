import { describe, expect, it } from 'vitest';
import { baseModelRecords } from '~/shared/constants/basemodel.constants';
import { getAirEcosystem } from '~/shared/utils/air';
import { allBaseModels, catalogue } from '../../../../packages/civitai-shared/src/basemodel2';

// The AIR segment is public (API, generation metadata): the catalogue must emit exactly what
// `getAirEcosystem` emits for every label.
describe('AIR segment parity', () => {
  it('every label emits the same segment', () => {
    const mismatches = baseModelRecords
      .filter((b) => catalogue.air(b.id) !== getAirEcosystem(b.name))
      .map((b) => `${b.name}: today ${getAirEcosystem(b.name)}, catalogue ${catalogue.air(b.id)}`);
    expect(mismatches).toEqual([]);
    expect(catalogue.air(baseModelRecords.find((b) => b.name === 'Pony')!.id)).toBe('sdxl');
  });

  // A raw training epoch's AIR is checked against the selected base model's segment.
  it('a base model only the catalogue has emits its catalogue segment', () => {
    const known = new Set(baseModelRecords.map((b) => b.name));
    const catalogueOnly = allBaseModels.filter((b) => !known.has(b.key));
    expect(catalogueOnly.length).toBeGreaterThan(0);
    for (const b of catalogueOnly) expect(getAirEcosystem(b.key)).toBe(catalogue.air(b.id));
  });
});
