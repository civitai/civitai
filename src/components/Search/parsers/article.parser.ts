import type { InstantSearchRoutingParser } from '~/components/Search/parsers/base';
import {
  parseSearchParams,
  searchParamsSchema,
  stringArrayParamSchema,
} from '~/components/Search/parsers/base';
import * as z from 'zod';
import { QS } from '~/utils/qs';
import { removeEmpty } from '~/utils/object-helpers';
import type { UiState } from 'instantsearch.js';
import { ARTICLES_SEARCH_INDEX } from '~/server/common/constants';

export const ArticlesSearchIndexSortBy = [
  ARTICLES_SEARCH_INDEX,
  `${ARTICLES_SEARCH_INDEX}:stats.favoriteCount:desc`,
  `${ARTICLES_SEARCH_INDEX}:stats.viewCount:desc`,
  `${ARTICLES_SEARCH_INDEX}:stats.commentCount:desc`,
  `${ARTICLES_SEARCH_INDEX}:stats.tippedAmountCount:desc`,
  `${ARTICLES_SEARCH_INDEX}:publishedAt:desc`,
] as const;

const defaultSortBy = ArticlesSearchIndexSortBy[0];

// Newest used to sort by createdAt; links saved or shared with that sort land on the new Newest.
const LEGACY_NEWEST_SORT = `${ARTICLES_SEARCH_INDEX}:createdAt:desc`;
const NEWEST_SORT = ArticlesSearchIndexSortBy[ArticlesSearchIndexSortBy.length - 1];

const articleSearchParamsSchema = searchParamsSchema
  .extend({
    index: z.literal('articles'),
    sortBy: z.preprocess(
      (value) => (value === LEGACY_NEWEST_SORT ? NEWEST_SORT : value),
      z.enum(ArticlesSearchIndexSortBy)
    ),
    tags: stringArrayParamSchema,
    users: stringArrayParamSchema,
  })
  .partial();

export type ArticleSearchParams = z.output<typeof articleSearchParamsSchema>;

export const articlesInstantSearchRoutingParser: InstantSearchRoutingParser = {
  parseURL: ({ location }) => {
    const articleSearchIndexData = parseSearchParams(
      articleSearchParamsSchema,
      QS.parse(location.search)
    );

    return { [ARTICLES_SEARCH_INDEX]: removeEmpty(articleSearchIndexData) };
  },
  routeToState: (routeState: UiState) => {
    const articles: ArticleSearchParams = (routeState[ARTICLES_SEARCH_INDEX] ||
      {}) as ArticleSearchParams;
    const refinementList: Record<string, string[]> = removeEmpty({
      'tags.name': articles.tags as string[],
      'user.username': articles.users as string[],
    });

    const { query, sortBy } = articles;

    return {
      [ARTICLES_SEARCH_INDEX]: {
        sortBy: sortBy ?? defaultSortBy,
        refinementList,
        query,
      },
    };
  },
  stateToRoute: (uiState: UiState) => {
    const tags = uiState[ARTICLES_SEARCH_INDEX].refinementList?.['tags.name'];
    const users = uiState[ARTICLES_SEARCH_INDEX].refinementList?.['user.username'];

    const sortBy =
      (uiState[ARTICLES_SEARCH_INDEX].sortBy as ArticleSearchParams['sortBy']) || defaultSortBy;

    const { query } = uiState[ARTICLES_SEARCH_INDEX];

    const state: ArticleSearchParams = {
      tags,
      users,
      sortBy,
      query,
    };

    return {
      [ARTICLES_SEARCH_INDEX]: state,
    };
  },
};
