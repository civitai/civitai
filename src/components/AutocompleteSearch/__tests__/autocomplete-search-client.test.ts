import { describe, expect, it, vi } from 'vitest';
import { createAutocompleteSearchClient } from '~/components/AutocompleteSearch/autocomplete-search-client';
import type { createSongSearch } from '~/components/Search/songSearchClient';
import type { createSemanticModel3DSearch } from '~/components/Search/semanticModel3DSearchClient';
import {
  MODELS_3D_SEARCH_INDEX,
  MODELS_SEARCH_INDEX,
  SONGS_SEARCH_INDEX,
} from '~/server/common/constants';

type Base = Parameters<typeof createAutocompleteSearchClient>[0];

describe("the header bar's search client", () => {
  it('answers songs from the song search and everything else from Meilisearch', async () => {
    const meili = {
      search: vi.fn(async (requests: { indexName: string }[]) => ({
        results: requests.map((r) => ({ index: r.indexName, hits: [], nbHits: 0 })),
      })),
    };
    const searchSongs = vi.fn(async (indexName: string) => ({
      index: indexName,
      hits: [{ objectID: '1', id: 1 }],
      nbHits: 1,
    }));
    const client = createAutocompleteSearchClient(
      meili as unknown as Base,
      searchSongs as unknown as ReturnType<typeof createSongSearch>
    );
    const params = { query: 'night drive', hitsPerPage: 6 };
    const response = (await client.search([
      { indexName: SONGS_SEARCH_INDEX, params },
      { indexName: MODELS_SEARCH_INDEX, params },
    ] as never)) as { results: { index: string; hits: { objectID: string }[] }[] };

    expect(searchSongs).toHaveBeenCalledTimes(1);
    expect(searchSongs.mock.calls[0][0]).toBe(SONGS_SEARCH_INDEX);
    expect(response.results[0].hits.map((hit) => hit.objectID)).toEqual(['1']);
    const sentToMeili = meili.search.mock.calls.flatMap(([requests]) =>
      requests.map((r) => r.indexName)
    );
    expect(sentToMeili).toEqual([MODELS_SEARCH_INDEX]);
  });

  it('answers 3D models from the 3D model search, never from Meilisearch', async () => {
    const meili = {
      search: vi.fn(async (requests: { indexName: string }[]) => ({
        results: requests.map((r) => ({ index: r.indexName, hits: [], nbHits: 0 })),
      })),
    };
    const searchModels3D = vi.fn(async (indexName: string) => ({
      index: indexName,
      hits: [{ objectID: '3', id: 3 }],
      nbHits: 1,
    }));
    const client = createAutocompleteSearchClient(
      meili as unknown as Base,
      undefined,
      searchModels3D as unknown as ReturnType<typeof createSemanticModel3DSearch>
    );
    const params = { query: 'dragon', hitsPerPage: 6 };
    const response = (await client.search([
      { indexName: MODELS_3D_SEARCH_INDEX, params },
      { indexName: MODELS_SEARCH_INDEX, params },
    ] as never)) as { results: { index: string; hits: { objectID: string }[] }[] };

    expect(searchModels3D.mock.calls.map(([indexName]) => indexName)).toEqual([
      MODELS_3D_SEARCH_INDEX,
    ]);
    expect(response.results[0].hits.map((hit) => hit.objectID)).toEqual(['3']);
    expect(
      meili.search.mock.calls.flatMap(([requests]) => requests.map((r) => r.indexName))
    ).toEqual([MODELS_SEARCH_INDEX]);
  });
});
