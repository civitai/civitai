import { CommercialUse } from '~/shared/utils/prisma/enums';

type LicensePermissions = {
  allowNoCredit: boolean;
  allowCommercialUse: CommercialUse[];
  allowDerivatives: boolean;
  /** Already resolved through `allowsDifferentLicenseOnMerges`, as the search index stores it. */
  allowDifferentLicense: boolean;
};

/**
 * The eight license terms a model page lists, in its order and wording. Each names the stored
 * permission it reads, so the model page and the Search filter cannot disagree about what a term
 * means: `field` and `value` are what the models search index stores under `permissions.*`.
 */
export const MODEL_LICENSE_TERMS = [
  {
    key: 'noCredit',
    label: 'Use the model without crediting the creator',
    field: 'allowNoCredit',
    value: true,
  },
  {
    key: 'sellImages',
    label: 'Sell images they generate',
    field: 'allowCommercialUse',
    value: CommercialUse.Image,
  },
  {
    key: 'rent',
    label: 'Run on services that generate for money',
    field: 'allowCommercialUse',
    value: CommercialUse.Rent,
  },
  {
    key: 'rentCivit',
    label: 'Run on Civitai',
    field: 'allowCommercialUse',
    value: CommercialUse.RentCivit,
  },
  {
    key: 'merges',
    label: 'Share merges using this model',
    field: 'allowDerivatives',
    value: true,
  },
  { key: 'sell', label: 'Sell this model', field: 'allowCommercialUse', value: CommercialUse.Sell },
  {
    key: 'sellMerges',
    label: 'Sell merges using this model',
    field: 'allowCommercialUse',
    value: CommercialUse.SellMerge,
  },
  {
    key: 'differentLicense',
    label: 'Have different permissions when sharing merges',
    field: 'allowDifferentLicense',
    value: true,
  },
] as const satisfies ReadonlyArray<{
  key: string;
  label: string;
  field: keyof LicensePermissions;
  value: true | CommercialUse;
}>;

export type ModelLicenseTerm = (typeof MODEL_LICENSE_TERMS)[number];
export type ModelLicenseTermKey = ModelLicenseTerm['key'];

export function allowsLicenseTerm(permissions: LicensePermissions, term: ModelLicenseTerm) {
  return term.field === 'allowCommercialUse'
    ? permissions.allowCommercialUse.includes(term.value)
    : permissions[term.field];
}
