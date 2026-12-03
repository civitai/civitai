import { CommercialUse } from '~/shared/utils/prisma/enums';

/**
 * The Commercial use filter's choices. Each sends `allowCommercialUse`, which matches a model
 * allowing ANY of its values, so a pair stands for one meaning. Generation services is
 * PermissionIndicator's badge group; its commercial badge is split into images and model resale,
 * following its explanation rows.
 */
export const COMMERCIAL_USE_FILTERS = [
  { value: 'images', label: 'Sell generated images', uses: [CommercialUse.Image] },
  {
    value: 'services',
    label: 'Run on generation services',
    uses: [CommercialUse.RentCivit, CommercialUse.Rent],
  },
  {
    value: 'models',
    label: 'Sell the model or merges',
    uses: [CommercialUse.Sell, CommercialUse.SellMerge],
  },
] as const;

export type CommercialUseFilter = (typeof COMMERCIAL_USE_FILTERS)[number]['value'];

/** The choice a stored `allowCommercialUse` came from; undefined for none or a hand-written URL. */
export function commercialUseFilterOf(uses: readonly CommercialUse[] | undefined) {
  if (!uses?.length) return undefined;
  const key = [...uses].sort().join();
  return COMMERCIAL_USE_FILTERS.find((f) => [...f.uses].sort().join() === key)?.value;
}

export const commercialUsesOf = (value: string | null | undefined) =>
  COMMERCIAL_USE_FILTERS.find((f) => f.value === value)?.uses.slice();
