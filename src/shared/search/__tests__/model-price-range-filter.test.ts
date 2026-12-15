import { describe, expect, it } from 'vitest';
import { modelsFilterableAttributes } from '~/server/search-index/filterable-attributes';
import {
  modelPriceRangeFilterClause,
  PRICE_RANGE_FILTER_FIELD,
} from '~/shared/search/model-price-range-filter';

// The models feed's price rule (#11385), so Search and the feed answer a range the same way.
describe('modelPriceRangeFilterClause', () => {
  it('filters nothing without a bound, or with only a minimum of 0', () => {
    expect(modelPriceRangeFilterClause({})).toBeNull();
    expect(modelPriceRangeFilterClause({ priceMin: 0 })).toBeNull();
  });

  // Two comparisons on flattened versions[] could each be met by a different version.
  it('puts both bounds in one range, so a single version must satisfy them', () => {
    expect(modelPriceRangeFilterClause({ priceMin: 10, priceMax: 50 })).toBe(
      'versions.price 10 TO 50'
    );
  });

  it('min 1 is paid only: documents without a price drop out', () => {
    expect(modelPriceRangeFilterClause({ priceMin: 1 })).toBe('versions.price >= 1');
  });

  // Documents written before the field are the un-reindexed free models; they must stay visible.
  it('max 0 is free only, including documents written before the field', () => {
    expect(modelPriceRangeFilterClause({ priceMax: 0 })).toBe(
      '(versions.price <= 0 OR NOT versions.price EXISTS)'
    );
  });

  it('filters on an attribute the models index declares filterable', () => {
    expect(modelsFilterableAttributes).toContain(PRICE_RANGE_FILTER_FIELD);
  });
});
