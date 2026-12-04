import { describe, expect, it, vi } from 'vitest';
import { createSongSearch, withSongSearch } from '~/components/Search/songSearchClient';
import { buildBrowsingLevelFilters, joinFilterClauses } from '~/components/Search/search-filters';
import { NsfwLevel } from '~/server/common/enums';
import { MODELS_SEARCH_INDEX, SONGS_SEARCH_INDEX } from '~/server/common/constants';

type SearchClient = Parameters<typeof withSongSearch>[0];
type SongSearch = NonNullable<Parameters<typeof createSongSearch>[0]>['search'];

const { PG, PG13, R } = NsfwLevel;

const song = (id: number, cover?: { nsfwLevel: number }) => ({
  id,
  title: `Song ${id}`,
  user: { id: 7, username: 'composer' },
  duration: 180,
  nsfwLevel: PG,
  tagIds: [],
  cover: cover && { id: 500 + id, url: `cover-${id}`, hash: null, nsfwLevel: cover.nsfwLevel },
});

const meili = () => ({
  search: vi.fn(async (requests: { indexName: string }[]) => ({
    results: requests.map((r) => ({ index: r.indexName, hits: [{ objectID: 'meili' }] })),
  })),
});

const levelFilter = (browsingLevel: number) =>
  joinFilterClauses(buildBrowsingLevelFilters({ attribute: 'nsfwLevel', browsingLevel }));

const params = (over: object = {}) => ({
  query: 'night drive',
  hitsPerPage: 6,
  filters: levelFilter(PG | PG13),
  ...over,
});

describe('song search routing', () => {
  it('answers songs from the song search and never asks Meilisearch for them, in request order', async () => {
    const client = meili();
    const search = vi.fn(async () => ({ ids: [1], hits: [song(1)] }));
    const wrapped = withSongSearch(
      client as unknown as SearchClient,
      createSongSearch({ search: search as unknown as SongSearch })
    );
    const response = (await wrapped.search([
      { indexName: MODELS_SEARCH_INDEX, params: params() },
      { indexName: SONGS_SEARCH_INDEX, params: params() },
    ] as never)) as { results: { hits: { objectID: string }[] }[] };

    expect(
      client.search.mock.calls.flatMap(([requests]) => requests.map((r) => r.indexName))
    ).toEqual([MODELS_SEARCH_INDEX]);
    expect(response.results.map((r) => r.hits[0].objectID)).toEqual(['meili', '1']);
  });
});

describe('song search request and hits', () => {
  it('sends an empty query nowhere', async () => {
    const search = vi.fn(async () => ({ ids: [1], hits: [song(1)] }));
    const searchSongs = createSongSearch({ search: search as unknown as SongSearch });
    const empty = (await searchSongs(SONGS_SEARCH_INDEX, params({ query: ' ' }))) as {
      hits: unknown[];
    };
    expect(search).not.toHaveBeenCalled();
    expect(empty.hits).toEqual([]);
    // Control: a query does reach the song search.
    await searchSongs(SONGS_SEARCH_INDEX, params());
    expect(search).toHaveBeenCalledTimes(1);
  });

  it('reads the browsing level out of the filter and searches by relevance', async () => {
    const search = vi.fn(async () => ({ ids: [], hits: [] }));
    await createSongSearch({ search: search as unknown as SongSearch })(
      SONGS_SEARCH_INDEX,
      params({ query: ' night drive ', filters: levelFilter(PG | PG13 | R) })
    );
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'night drive',
        sort: 'relevance',
        limit: 6,
        browsingLevel: PG | PG13 | R,
      })
    );
  });

  it('keys hits by objectID, counts only the hits it returns, and drops a cover above the level', async () => {
    const search = vi.fn(async () => ({
      ids: [1, 2],
      hits: [song(1, { nsfwLevel: R }), song(2, { nsfwLevel: PG })],
    }));
    const result = (await createSongSearch({ search: search as unknown as SongSearch })(
      SONGS_SEARCH_INDEX,
      params({ filters: levelFilter(PG | PG13) })
    )) as { hits: { objectID: string; cover?: { url: string } }[]; nbHits: number };

    expect(result.hits.map((hit) => hit.objectID)).toEqual(['1', '2']);
    expect(result.nbHits).toBe(2);
    expect(result.hits[0].cover).toBeUndefined();
    expect(result.hits[1].cover?.url).toBe('cover-2');
  });

  it('lets a failure through to the resilient client rather than answering nothing', async () => {
    const tooMany = Object.assign(new Error('Too many requests'), { code: 'TOO_MANY_REQUESTS' });
    const search = vi.fn(async () => {
      throw tooMany;
    });
    await expect(
      createSongSearch({ search: search as unknown as SongSearch })(SONGS_SEARCH_INDEX, params())
    ).rejects.toBe(tooMany);
  });
});
