import { describe, expect, it } from 'vitest';
import { indexedPermissions } from '~/server/search-index/models-index-permissions';
import { CommercialUse } from '~/shared/utils/prisma/enums';

// The license filter on Search > Models reads these fields. A Krea 2 checkpoint whose creator ticked
// "different permissions on merges" came back for that term although its page says it isn't allowed.
const permissive = {
  allowNoCredit: true,
  allowCommercialUse: [CommercialUse.Image, CommercialUse.RentCivit, CommercialUse.Sell],
  allowDerivatives: true,
  allowDifferentLicense: true,
};

describe('indexedPermissions', () => {
  it('indexes merges as same-license on a base that requires it', () => {
    expect(indexedPermissions(permissive, 'Krea 2').allowDifferentLicense).toBe(false);
  });

  it('indexes no commercial use on a non-commercial base', () => {
    expect(indexedPermissions(permissive, 'Qwen 2.1').allowCommercialUse).toEqual([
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
