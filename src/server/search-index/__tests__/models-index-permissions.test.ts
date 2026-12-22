import { describe, expect, it } from 'vitest';
import { indexedPermissions } from '~/server/search-index/models-index-permissions';
import { CommercialUse } from '~/shared/utils/prisma/enums';

// The license filter on Search > Models reads these fields, and must match what the model page shows.
const permissive = {
  allowNoCredit: true,
  allowCommercialUse: [CommercialUse.Image, CommercialUse.RentCivit, CommercialUse.Sell],
  allowDerivatives: true,
  allowDifferentLicense: true,
};

describe('indexedPermissions', () => {
  it("keeps the creator's merge term on a base whose license binds merges", () => {
    expect(indexedPermissions(permissive, 'Krea 2').allowDifferentLicense).toBe(true);
  });

  it('indexes no commercial use on a non-commercial base', () => {
    expect(indexedPermissions(permissive, 'Ideogram 4.0').allowCommercialUse).toEqual([
      CommercialUse.None,
    ]);
  });

  it('keeps what the creator stored on an unrestricted base', () => {
    expect(indexedPermissions(permissive, 'SDXL 1.0')).toEqual(permissive);
  });

  it('still drops different-license when merges are off', () => {
    expect(
      indexedPermissions({ ...permissive, allowDerivatives: false }, 'SDXL 1.0')
        .allowDifferentLicense
    ).toBe(false);
  });
});
