import type { FilterClause } from '~/shared/utils/meili-filter';
import { exists, not, or } from '~/shared/utils/meili-filter';

/** Each published version's list price in Buzz: 0 when free, absent when gated without a price. */
export const PRICE_RANGE_FILTER_FIELD = 'versions.price';

export type PriceRange = { priceMin?: number; priceMax?: number };

/**
 * A model matches when ONE of its versions is priced in range, the models feed's rule (#11385).
 *
 * 🔴 Both bounds go in one `TO`, never `>= AND <=`. Meilisearch flattens `versions[]`, so two
 * separate comparisons can each be met by a different version: versions priced 5 and 500 would
 * match 10-50. A `TO` is one range lookup over the values, so one version must satisfy both.
 *
 * Without a minimum, a document with no `versions.price` also matches: it predates the field, and
 * only gated models were reindexed for it, so an absent price is a free model. Like Hide Paid, that
 * fails open for a gated model the reindex missed. With a minimum the absent ones drop out, which
 * is right for the same reason.
 */
export function modelPriceRangeFilterClause({
  priceMin,
  priceMax,
}: PriceRange): FilterClause | null {
  const min = priceMin || undefined;
  const field = PRICE_RANGE_FILTER_FIELD;
  if (min != null && priceMax != null) return `${field} ${min} TO ${priceMax}`;
  if (min != null) return `${field} >= ${min}`;
  if (priceMax != null) return or(`${field} <= ${priceMax}`, not(exists(field)));
  return null;
}

/** A version's indexed list price: what the feed's `paidAccessPriceSql` computes for it. */
export function indexedVersionPrice(gated: boolean, price: number | undefined): number | null {
  if (!gated) return 0;
  return typeof price === 'number' && Number.isFinite(price) ? price : null;
}
