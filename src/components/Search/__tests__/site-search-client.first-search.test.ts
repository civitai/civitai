import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_SEARCH_HOST: 'http://search.test/',
    NEXT_PUBLIC_SEARCH_CLIENT_KEY: 'public-key',
  },
  formatErrors: () => [],
}));

const { createInstantMeiliSearch } = await import('~/components/Search/site-search-client');
const { setSiteSearchProxyEnabled } = await import('~/components/Search/site-search-transport');

/**
 * The first search on a page makes two requests: the index's facet values with no query and no
 * filters (what `keepZeroFacets` fills zero counts from), and the search itself. The first result
 * image cannot start loading before the search answers, so the search must not wait for the facet
 * request to come back first.
 */

type Sent = { body: { queries: { q?: string; indexUid: string }[] }; answer: (b: unknown) => void };

let sent: Sent[] = [];
const fetchMock = vi.fn((_url: string, init: RequestInit) => {
  return new Promise<Response>((resolve) => {
    sent.push({
      body: JSON.parse(init.body as string),
      answer: (b) => resolve(new Response(JSON.stringify(b), { status: 200 })),
    });
  });
});

type SearchRequests = Parameters<ReturnType<typeof createInstantMeiliSearch>['search']>[0];

const INDEX = 'models_v9';
const searchFor = (query: string): SearchRequests => [
  { indexName: INDEX, params: { query, facets: ['type'], hitsPerPage: 2, page: 0 } },
];
const request = searchFor('anime');

// The two requests told apart by what they carry, not by the order they left in.
const facetRequest = () => sent.find((s) => s.body.queries.every((q) => !q.q));
const searchRequest = () => sent.find((s) => s.body.queries.some((q) => q.q === 'anime'));

const facetAnswer = {
  results: [
    {
      indexUid: INDEX,
      hits: [],
      facetDistribution: { type: { LORA: 7, Checkpoint: 4 } },
      estimatedTotalHits: 11,
      processingTimeMs: 1,
      limit: 3,
      offset: 0,
      query: '',
    },
  ],
};
const searchAnswer = {
  results: [
    {
      indexUid: INDEX,
      hits: [{ id: 101 }, { id: 102 }],
      facetDistribution: { type: { LORA: 2 } },
      estimatedTotalHits: 2,
      processingTimeMs: 1,
      limit: 3,
      offset: 0,
      query: 'anime',
    },
  ],
};

beforeEach(() => {
  sent = [];
  setSiteSearchProxyEnabled(true);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockClear();
  setSiteSearchProxyEnabled(false);
});

describe('the first search on a search page', () => {
  it('sends the search without waiting for the facet request to answer', async () => {
    const client = createInstantMeiliSearch({ primaryKey: 'id', keepZeroFacets: true });
    const pending = client.search(request);

    // Nothing has answered yet: both requests must already be on the wire.
    await vi.waitFor(() => expect(sent).toHaveLength(2), { timeout: 500 });
    expect(facetRequest()).toBeDefined();
    expect(searchRequest()).toBeDefined();

    facetRequest()!.answer(facetAnswer);
    searchRequest()!.answer(searchAnswer);
    const { results } = await pending;
    expect((results[0] as { hits: { id: number }[] }).hits.map((h) => h.id)).toEqual([101, 102]);
  });

  // Invariant guard, not regression coverage: zero counts were filled before the change too. It
  // pins that answering the search first still waits for, and uses, the facet answer.
  it('still fills zero facet counts when the search answers before the facet request', async () => {
    const client = createInstantMeiliSearch({ primaryKey: 'id', keepZeroFacets: true });
    const pending = client.search(request);
    let settled = false;
    void pending.then(() => (settled = true));

    await vi.waitFor(() => expect(facetRequest()).toBeDefined(), { timeout: 500 });
    // Pre-change the search leaves only after the facet answer; answer in whichever order the
    // requests allow, the search first when it is already out.
    if (searchRequest()) {
      searchRequest()!.answer(searchAnswer);
      await new Promise((r) => setTimeout(r, 20));
      expect(settled).toBe(false);
      facetRequest()!.answer(facetAnswer);
    } else {
      facetRequest()!.answer(facetAnswer);
      await vi.waitFor(() => expect(searchRequest()).toBeDefined(), { timeout: 500 });
      searchRequest()!.answer(searchAnswer);
    }

    const { results } = await pending;
    expect((results[0] as { facets: Record<string, Record<string, number>> }).facets).toEqual({
      type: { LORA: 2, Checkpoint: 0 },
    });
  });

  it('asks for the facet values only once per index', async () => {
    const client = createInstantMeiliSearch({ primaryKey: 'id', keepZeroFacets: true });
    const first = client.search(request);
    await vi.waitFor(() => expect(facetRequest()).toBeDefined(), { timeout: 500 });
    facetRequest()!.answer(facetAnswer);
    await vi.waitFor(() => expect(searchRequest()).toBeDefined(), { timeout: 500 });
    searchRequest()!.answer(searchAnswer);
    await first;

    sent = [];
    const next = client.search(searchFor('cat'));
    await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 500 });
    expect(sent[0].body.queries[0].q).toBe('cat');
    sent[0].answer({ results: [{ ...searchAnswer.results[0], query: 'cat' }] });
    await next;
    expect(sent).toHaveLength(1);
  });
});
