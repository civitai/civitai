import type { InstantSearchProps } from 'react-instantsearch';
import {
  createOffsetPager,
  emptyResult,
  readBrowsingLevel,
  type RequestParams,
} from '~/components/Search/semanticImageSearchClient';
import { routeToSemanticSearch } from '~/components/Search/semanticSearchRouting';
import { shownCovers } from '~/components/MusicPlayer/useMusicPlayerCover';
import { SONGS_SEARCH_INDEX } from '~/server/common/constants';
import type { SongSearchHit } from '~/server/services/song-search.service';
import { trpcVanilla } from '~/utils/trpc';

/**
 * The search bar's songs answer from `image.searchSongsAsYouType`, shaped as a Meilisearch
 * response. Every songs request goes there: the browser's search token and the `/api/search` proxy
 * grant no songs index, and the server applies the `music` flag.
 */

type SearchClient = NonNullable<InstantSearchProps['searchClient']>;
type SearchInput = Parameters<typeof trpcVanilla.image.searchSongsAsYouType.query>[0];
type SearchOutput = Awaited<ReturnType<typeof trpcVanilla.image.searchSongsAsYouType.query>>;

const toHit = (hit: SongSearchHit) => ({ ...hit, objectID: String(hit.id) });

export function createSongSearch({
  search = (input: SearchInput) => trpcVanilla.image.searchSongsAsYouType.query(input),
}: { search?: (input: SearchInput) => Promise<SearchOutput> } = {}) {
  const fetchPage = createOffsetPager();

  return async function searchSongs(indexName: string, params: RequestParams) {
    const query = params.query?.trim();
    const hitsPerPage = params.hitsPerPage ?? 0;
    const empty = emptyResult(indexName, params);
    // Opening the picker or clearing the box spends none of the keystroke limit.
    if (!query || hitsPerPage === 0) return empty;

    const browsingLevel = readBrowsingLevel(params.filters);
    const page = await fetchPage({
      query,
      filters: { sort: 'relevance' as const, browsingLevel },
      hitsPerPage,
      page: params.page,
      search: async (input) => {
        const result = await search(input);
        const covers = shownCovers(
          (result.hits ?? []).flatMap(({ id, cover }) => (cover ? [{ ...cover, songId: id }] : [])),
          browsingLevel ?? 0
        );
        return {
          items: (result.hits ?? []).map((hit) => ({ ...hit, cover: covers.get(hit.id) })),
          nextCursor: result.nextCursor,
          latencyMs: 0,
        };
      },
      toHit,
    });
    return { ...empty, ...page };
  };
}

export function withSongSearch(client: SearchClient, searchSongs = createSongSearch()) {
  return routeToSemanticSearch(
    client,
    (indexName) => indexName === SONGS_SEARCH_INDEX,
    searchSongs
  );
}
