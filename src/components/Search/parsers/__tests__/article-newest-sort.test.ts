import { describe, expect, it } from 'vitest';
import {
  ArticlesSearchIndexSortBy,
  articlesInstantSearchRoutingParser,
} from '~/components/Search/parsers/article.parser';
import { ARTICLES_SEARCH_INDEX } from '~/server/common/constants';

// The articles page offers Newest as the last sort option. The public article list orders by
// publishedAt, so an article drafted early and published late must not sort by its createdAt.
describe('articles search Newest sort', () => {
  it('sorts the index by publishedAt', () => {
    const newest = ArticlesSearchIndexSortBy[ArticlesSearchIndexSortBy.length - 1];
    expect(newest).toBe(`${ARTICLES_SEARCH_INDEX}:publishedAt:desc`);
  });

  it('no longer offers a createdAt sort', () => {
    expect(ArticlesSearchIndexSortBy.some((s) => s.includes('createdAt'))).toBe(false);
  });

  // A link saved or shared as "Newest" before the switch carries the createdAt sort.
  it('maps a saved createdAt sort link onto Newest', () => {
    const state = articlesInstantSearchRoutingParser.parseURL({
      location: {
        search: `?sortBy=${encodeURIComponent(`${ARTICLES_SEARCH_INDEX}:createdAt:desc`)}`,
      },
    } as { location: Location });
    expect(state[ARTICLES_SEARCH_INDEX]?.sortBy).toBe(`${ARTICLES_SEARCH_INDEX}:publishedAt:desc`);
  });
});
