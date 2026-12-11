import { describe, expect, it } from 'vitest';
import { modelsFilterableAttributes } from '~/server/search-index/filterable-attributes';
import {
  allowsLicenseTerm,
  MODEL_LICENSE_TERMS,
} from '~/shared/constants/model-license-terms.constants';
import { licenseFilterField, modelLicenseFilterClause } from '~/shared/search/model-license-filter';
import { CommercialUse } from '~/shared/utils/prisma/enums';

const nothingAllowed = {
  allowNoCredit: false,
  allowCommercialUse: [] as CommercialUse[],
  allowDerivatives: false,
  allowDifferentLicense: false,
};

describe('modelLicenseFilterClause', () => {
  it('filters nothing until a term is checked', () => {
    expect(modelLicenseFilterClause([])).toBeNull();
  });

  // A term on an attribute the index does not list as filterable fails the whole search (400).
  it.each(MODEL_LICENSE_TERMS.map((t) => [t.key, licenseFilterField(t.field)]))(
    '"%s" filters on %s, which the models index declares filterable',
    (_key, attribute) => {
      expect(modelsFilterableAttributes).toContain(attribute);
    }
  );

  it('requires every checked term', () => {
    expect(modelLicenseFilterClause(['sellImages', 'merges'])).toBe(
      '(permissions.allowCommercialUse = "Image" AND permissions.allowDerivatives = true)'
    );
  });
});

describe('MODEL_LICENSE_TERMS', () => {
  it('has a term for every commercial use a creator can grant', () => {
    const covered = MODEL_LICENSE_TERMS.flatMap((t) =>
      t.field === 'allowCommercialUse' ? [t.value] : []
    );
    const grantable = Object.values(CommercialUse).filter((u) => u !== CommercialUse.None);
    expect([...covered].sort()).toEqual([...grantable].sort());
  });

  // Granting exactly one permission must tick exactly one term, or two checkboxes filter the same thing.
  it.each(MODEL_LICENSE_TERMS.map((t) => [t.key, t] as const))(
    'granting only "%s" allows that term and no other',
    (key, term) => {
      const permissions =
        term.field === 'allowCommercialUse'
          ? { ...nothingAllowed, allowCommercialUse: [term.value] }
          : { ...nothingAllowed, [term.field]: true };
      const allowed = MODEL_LICENSE_TERMS.filter((t) => allowsLicenseTerm(permissions, t));
      expect(allowed.map((t) => t.key)).toEqual([key]);
    }
  );
});
