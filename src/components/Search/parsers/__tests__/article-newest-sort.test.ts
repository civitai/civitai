import { describe, expect, it } from 'vitest';
import { articlesInstantSearchRoutingParser } from '~/components/Search/parsers/article.parser';
import { ARTICLES_SEARCH_INDEX } from '~/server/common/constants';

describe('articles search Newest sort', () => {
  it('maps a saved createdAt sort link onto Newest', () => {
    const state = articlesInstantSearchRoutingParser.parseURL({
      location: {
        search: `?sortBy=${encodeURIComponent(`${ARTICLES_SEARCH_INDEX}:createdAt:desc`)}`,
      },
    } as { location: Location });
    expect(state[ARTICLES_SEARCH_INDEX]?.sortBy).toBe(`${ARTICLES_SEARCH_INDEX}:publishedAt:desc`);
  });
});
