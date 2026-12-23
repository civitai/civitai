import { baseModelKeys } from '@civitai/shared/basemodel2';
import { SEARCH_FACET_LIMIT } from '~/shared/constants/search.constants';
import { describe, expect, it } from 'vitest';

describe('SEARCH_FACET_LIMIT', () => {
  it('leaves room for every base model, so the search base-model filter never truncates', () => {
    // Headroom: new base models land often; fail before the cap is reached, not after.
    expect(baseModelKeys.length + 20).toBeLessThanOrEqual(SEARCH_FACET_LIMIT);
  });
});
