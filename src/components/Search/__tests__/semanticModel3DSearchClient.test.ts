import { describe, expect, it, vi } from 'vitest';
import {
  createSemanticModel3DSearch,
  withSemanticModel3DSearch,
} from '~/components/Search/semanticModel3DSearchClient';
import { transformItems } from '~/components/Search/search.utils2';
import { buildBrowsingLevelFilters, joinFilterClauses } from '~/components/Search/search-filters';
import { NsfwLevel } from '~/server/common/enums';
import { MODELS_3D_SEARCH_INDEX, MODELS_SEARCH_INDEX } from '~/server/common/constants';

type SearchClient = Parameters<typeof withSemanticModel3DSearch>[0];
type Model3DSearch = NonNullable<Parameters<typeof createSemanticModel3DSearch>[0]>['search'];

const { PG, PG13 } = NsfwLevel;

const model3d = (id: number) => ({ id, name: `Model ${id}`, user: { id: 7 }, nsfwLevel: PG });

const meili = () => ({
  search: vi.fn(async (requests: { indexName: string }[]) => ({
    results: requests.map((r) => ({ index: r.indexName, hits: [{ objectID: 'meili' }] })),
  })),
});

const params = (over: object = {}) => ({
  query: 'dragon',
  hitsPerPage: 6,
  filters: joinFilterClauses(
    buildBrowsingLevelFilters({ attribute: 'nsfwLevel', browsingLevel: PG | PG13 })
  ),
  ...over,
});

const wrap = (search: ReturnType<typeof vi.fn>, client = meili()) => ({
  client,
  wrapped: withSemanticModel3DSearch(
    client as unknown as SearchClient,
    createSemanticModel3DSearch({ search: search as unknown as Model3DSearch })
  ),
});

describe('3D model search routing', () => {
  it('answers 3D models from the semantic search and never asks Meilisearch for them', async () => {
    const search = vi.fn(async () => ({ items: [model3d(1)], latencyMs: 0 }));
    const { client, wrapped } = wrap(search);

    const response = (await wrapped.search([
      { indexName: MODELS_SEARCH_INDEX, params: params() },
      { indexName: MODELS_3D_SEARCH_INDEX, params: params() },
    ] as never)) as { results: { hits: { objectID: string }[] }[] };

    expect(
      client.search.mock.calls.flatMap(([requests]) => requests.map((r) => r.indexName))
    ).toEqual([MODELS_SEARCH_INDEX]);
    expect(response.results.map((r) => r.hits[0].objectID)).toEqual(['meili', '1']);
  });
});

describe('3D model search request and hits', () => {
  it("sends the typed text and the bar's browsing level", async () => {
    const search = vi.fn(async () => ({ items: [], latencyMs: 0 }));
    const { wrapped } = wrap(search);

    await wrapped.search([{ indexName: MODELS_3D_SEARCH_INDEX, params: params() }] as never);

    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'dragon', browsingLevel: PG | PG13, limit: 6 })
    );
  });

  it('spends no search on an empty box', async () => {
    const search = vi.fn(async () => ({ items: [model3d(1)], latencyMs: 0 }));
    const { wrapped } = wrap(search);

    const response = (await wrapped.search([
      { indexName: MODELS_3D_SEARCH_INDEX, params: params({ query: '  ' }) },
    ] as never)) as { results: { hits: unknown[] }[] };

    expect(search).not.toHaveBeenCalled();
    expect(response.results[0].hits).toEqual([]);
  });

  it('hands the bar its hits through the shared transform', async () => {
    const search = vi.fn(async () => ({ items: [model3d(4), model3d(9)], latencyMs: 0 }));
    const { wrapped } = wrap(search);

    const response = (await wrapped.search([
      { indexName: MODELS_3D_SEARCH_INDEX, params: params() },
    ] as never)) as { results: { index: string; nbHits: number; hits: { id: number }[] }[] };
    const [result] = response.results;

    expect(result.index).toBe(MODELS_3D_SEARCH_INDEX);
    expect(transformItems(result.hits, { results: result } as never).map((hit) => hit.id)).toEqual([
      4, 9,
    ]);
  });
});
