import { describe, expect, it } from 'vitest';
import { baseModelRecords } from '~/shared/constants/basemodel.constants';
import { getAirEcosystem } from '~/shared/utils/air';
import { catalogue } from '../../../../packages/civitai-shared/src/basemodel2';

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
});
