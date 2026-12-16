import type { InstantSearchProps } from 'react-instantsearch';
import {
  createOffsetPager,
  emptyResult,
  readBrowsingLevel,
  type RequestParams,
} from '~/components/Search/semanticImageSearchClient';
import { routeToSemanticSearch } from '~/components/Search/semanticSearchRouting';
import { MODELS_3D_SEARCH_INDEX } from '~/server/common/constants';
import { trpcVanilla } from '~/utils/trpc';

type SearchClient = NonNullable<InstantSearchProps['searchClient']>;
type SearchInput = Parameters<typeof trpcVanilla.semanticModel3DSearch.search.query>[0];
type SearchOutput = Awaited<ReturnType<typeof trpcVanilla.semanticModel3DSearch.search.query>>;
export type Model3DSearchRecord = SearchOutput['items'][number];

const toHit = (item: Model3DSearchRecord) => ({
  ...item,
  objectID: String(item.id),
});

/**
 * The search bar's 3D models answer from `semanticModel3DSearch.search`, shaped as a Meilisearch
 * response. Every 3D models request goes there: no Meilisearch index holds 3D models, and the
 * server applies the `semanticModel3DSearch` flag.
 */
export function createSemanticModel3DSearch({
  search = (input: SearchInput) => trpcVanilla.semanticModel3DSearch.search.query(input),
}: { search?: (input: SearchInput) => Promise<SearchOutput> } = {}) {
  const fetchPage = createOffsetPager();

  return async function searchModels3D(indexName: string, params: RequestParams) {
    const query = params.query?.trim();
    const hitsPerPage = params.hitsPerPage ?? 0;
    const empty = emptyResult(indexName, params);
    if (!query || hitsPerPage === 0) return empty;

    const page = await fetchPage({
      query,
      filters: { browsingLevel: readBrowsingLevel(params.filters) },
      hitsPerPage,
      page: params.page,
      search,
      toHit,
    });
    return { ...empty, ...page };
  };
}

export function withSemanticModel3DSearch(
  client: SearchClient,
  searchModels3D = createSemanticModel3DSearch()
) {
  return routeToSemanticSearch(
    client,
    (indexName) => indexName === MODELS_3D_SEARCH_INDEX,
    searchModels3D
  );
}
