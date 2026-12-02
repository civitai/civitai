/**
 * SSR prefetch via feed-go (`~/server/trpc/feed-go-ssr-prefetch`): when a page's
 * `image.getInfinite` prefetch is sent to feed-go, what is sent, which answers seed the dehydrated
 * state and which run Node's resolver instead, that a served answer dehydrates exactly as Node's
 * resolver's does, and the parity sample handed to the shadow sampler.
 *
 * Driven through `createFeedGoSsrPrefetch` with injected flag / random / fetch / shadow and a real
 * tRPC router + `createServerSideHelpers`, so the query key, the cached shape and the dehydrate step
 * are tRPC's and React Query's own.
 */
import { createServerSideHelpers } from '@trpc/react-query/server';
import { initTRPC } from '@trpc/server';
import superjson from 'superjson';
import { describe, expect, it, vi } from 'vitest';
import type {
  FeedGoSsrCallOutcome,
  FeedGoSsrPrefetchOutcome,
} from '~/server/prom/feed-go-ssr-prefetch.metrics';
import type { FeedGoSsrPrefetchConfig } from '~/server/trpc/feed-go-ssr-prefetch';
import {
  createFeedGoSsrPrefetch,
  readFeedGoSsrPrefetchConfig,
  SSR_PREFETCH_DEFAULT_TIMEOUT_MS,
} from '~/server/trpc/feed-go-ssr-prefetch';

const URL_ = 'http://feed-go.test:9090/internal/serve/image.getInfinite';

/** A page with a Date and an explicit undefined: what superjson annotates and JSON alone loses. */
const page = (ids: number[], extra: Record<string, unknown> = {}) => ({
  items: ids.map((id) => ({
    id,
    createdAt: new Date(Date.UTC(2026, 10, id)),
    hideMeta: undefined,
  })),
  nextCursor: `${ids[ids.length - 1]}|9`,
  ...extra,
});

function harness(over: Partial<FeedGoSsrPrefetchConfig> = {}) {
  const config: FeedGoSsrPrefetchConfig = {
    url: URL_,
    timeoutMs: 1_000,
    parityRate: 0,
    maxInFlight: 16,
    ...over,
  };
  const state = {
    resolverCalls: 0,
    resolverValue: page([1, 2]) as unknown,
    flag: true,
    entities: [] as string[],
    outcomes: [] as [FeedGoSsrPrefetchOutcome, string | undefined][],
    calls: [] as FeedGoSsrCallOutcome[],
    /** Each request a record / observe call carried (the `request` and `bot_class` labels' source). */
    labelled: [] as unknown[],
    shadow: [] as { req: unknown; input: string; value: unknown; sampledAt: number }[],
    shadowThrows: false,
  };
  const t = initTRPC.create({ transformer: superjson });
  const router = t.router({
    image: t.router({
      getInfinite: t.procedure
        .input((raw: unknown) => raw as Record<string, unknown>)
        .query(() => {
          state.resolverCalls++;
          return state.resolverValue;
        }),
    }),
  });
  const newSsg = () => createServerSideHelpers({ router, ctx: {}, transformer: superjson });
  const fetchMock = vi.fn<typeof fetch>();
  const prefetch = createFeedGoSsrPrefetch({
    config,
    enabled: (entity) => {
      state.entities.push(entity);
      return state.flag;
    },
    fetch: fetchMock,
    random: () => 0,
    shadow: (req, input, value, sampledAt) => {
      if (state.shadowThrows) throw new Error('sampler down');
      state.shadow.push({ req, input, value, sampledAt });
    },
    record: (outcome, req, reason) => {
      state.outcomes.push([outcome, reason]);
      state.labelled.push(req);
    },
    observeCall: (outcome, req) => {
      state.calls.push(outcome);
      state.labelled.push(req);
    },
  });
  return { config, state, newSsg, fetchMock, prefetch };
}

const INPUT = { modelVersionId: 7, limit: 20, withMeta: false, include: [], period: undefined };

const anonReq = {
  url: '/models/1/x',
  headers: {
    host: 'civitai.example',
    cookie: '_ga=1; __Secure-civ-token=tok; theme=dark',
    'cf-ipcountry': 'DE',
    'x-civitai-verified-bot': 'googlebot',
  },
};

const served = (value: unknown) =>
  new Response(JSON.stringify(superjson.serialize(value)), {
    status: 200,
    headers: { 'x-feed-go-served': 'go', 'content-type': 'application/json' },
  });

const handedBack = (reason: string) =>
  new Response(null, {
    status: 204,
    headers: { 'x-feed-go-served': 'node', 'x-feed-go-handback-reason': reason },
  });

/** The dehydrated state as the page hands it over, with the fetch timestamps zeroed. */
function dehydrated(ssg: ReturnType<ReturnType<typeof harness>['newSsg']>) {
  const state = superjson.deserialize(ssg.dehydrate() as never) as {
    queries: { dehydratedAt?: number; state: { dataUpdatedAt: number } }[];
  };
  expect(state.queries).toHaveLength(1);
  for (const q of state.queries) {
    q.state.dataUpdatedAt = 0;
    if (q.dehydratedAt !== undefined) q.dehydratedAt = 0;
  }
  return superjson.stringify(state);
}

describe('readFeedGoSsrPrefetchConfig', () => {
  it('is off by default and builds the endpoint URL from FEED_GO_SHADOW_URL', () => {
    expect(readFeedGoSsrPrefetchConfig({})).toEqual({
      url: undefined,
      timeoutMs: 400,
      parityRate: 0,
      maxInFlight: 16,
    });
    expect(SSR_PREFETCH_DEFAULT_TIMEOUT_MS).toBe(400);
    const c = readFeedGoSsrPrefetchConfig({
      FEED_GO_SHADOW_URL: 'http://feed-go.test:9090',
      FEED_GO_SSR_PREFETCH_TIMEOUT_MS: '750',
      FEED_GO_SSR_PREFETCH_PARITY_RATE: '0.25',
      FEED_GO_SSR_PREFETCH_MAX_IN_FLIGHT: '3',
    });
    expect(c).toEqual({ url: URL_, timeoutMs: 750, parityRate: 0.25, maxInFlight: 3 });
  });

  it('clamps the knobs and refuses a URL that is not http(s)', () => {
    const c = readFeedGoSsrPrefetchConfig({
      FEED_GO_SHADOW_URL: 'ftp://feed-go.test',
      FEED_GO_SSR_PREFETCH_TIMEOUT_MS: '999999',
      FEED_GO_SSR_PREFETCH_PARITY_RATE: '7',
    });
    expect(c.url).toBeUndefined();
    expect(c.timeoutMs).toBe(10_000);
    expect(c.parityRate).toBe(1);
    expect(readFeedGoSsrPrefetchConfig({ FEED_GO_SHADOW_URL: 'not a url' }).url).toBeUndefined();
  });
});

describe('off', () => {
  it.each([
    ['no URL', { url: undefined }],
    ['no URL, with a parity rate', { url: undefined, parityRate: 1 }],
  ])(
    '%s: the page call is prefetchInfinite, unchanged, and nothing is sent or counted',
    async (_, over) => {
      const h = harness(over);
      const prefetchInfinite = vi.fn(async () => undefined);
      const infiniteQueryOptions = vi.fn();
      const ssg = {
        queryClient: { prefetchInfiniteQuery: vi.fn(async () => undefined) },
        image: { getInfinite: { prefetchInfinite, infiniteQueryOptions } },
      };
      await h.prefetch.prefetchImageInfinite({ ssg, req: anonReq, session: null, input: INPUT });
      expect(prefetchInfinite).toHaveBeenCalledTimes(1);
      expect(prefetchInfinite).toHaveBeenCalledWith(INPUT);
      expect(infiniteQueryOptions).not.toHaveBeenCalled();
      expect(ssg.queryClient.prefetchInfiniteQuery).not.toHaveBeenCalled();
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.state.outcomes).toEqual([]);
      expect(h.state.shadow).toEqual([]);
    }
  );
});

describe('serving', () => {
  // What this proves is the SEEDING path: a value that arrives from feed-go lands in the dehydrated
  // state exactly as the same value from Node's resolver does. That feed-go's value equals Node's for
  // a real prefetch is not shown here; it rests on the shadow parity (feed-go's comparator, on the
  // decoded values of the page-prefetch samples).
  it("seeds the state with feed-go's answer exactly as the same value from Node's resolver", async () => {
    const h = harness();
    const value = page([4, 9], { source: 'feed' });
    h.fetchMock.mockResolvedValue(served(value));
    const goSsg = h.newSsg();
    await h.prefetch.prefetchImageInfinite({
      ssg: goSsg,
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.state.resolverCalls).toBe(0);
    expect(h.state.outcomes).toEqual([['served', undefined]]);
    expect(h.state.calls).toEqual(['served']);

    // The same value from Node's own resolver, through the page's original call.
    h.state.resolverValue = page([4, 9], { source: 'feed' });
    const nodeSsg = h.newSsg();
    await nodeSsg.image.getInfinite.prefetchInfinite(INPUT as never);
    expect(h.state.resolverCalls).toBe(1);
    expect(dehydrated(goSsg)).toBe(dehydrated(nodeSsg));

    // And the shape, literally: one page, a null page param, under tRPC's infinite key.
    const q = goSsg.queryClient.getQueryCache().getAll()[0];
    expect(q.queryKey).toEqual([['image', 'getInfinite'], { input: INPUT, type: 'infinite' }]);
    const data = q.state.data as { pages: unknown[]; pageParams: unknown[] };
    expect(data.pageParams).toEqual([null]);
    expect(data.pages).toHaveLength(1);
    expect((data.pages[0] as ReturnType<typeof page>).items[0].createdAt).toEqual(
      new Date(Date.UTC(2026, 10, 4))
    );
    const first = (data.pages[0] as ReturnType<typeof page>).items[0];
    expect(Object.prototype.hasOwnProperty.call(first, 'hideMeta')).toBe(true);
  });

  it('counts the outcome and the call against the page request (request and bot_class labels)', async () => {
    const h = harness();
    h.fetchMock.mockResolvedValue(served(page([1])));
    const dataReq = { ...anonReq, url: '/_next/data/b1/models/1/x.json' };
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: dataReq,
      session: null,
      input: INPUT,
    });
    expect(h.state.labelled).toEqual([dataReq, dataReq]);
  });

  it('sends the input as the web client would, and only the headers feed-go reads', async () => {
    const h = harness();
    h.fetchMock.mockResolvedValue(served(page([1])));
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body));
    expect(body).toEqual({
      input: JSON.stringify(superjson.serialize(INPUT)),
      headers: {
        host: 'civitai.example',
        'cf-ipcountry': 'DE',
        'x-civitai-verified-bot': 'googlebot',
        cookie: '__Secure-civ-token=tok',
      },
    });
    // The undefined key travels as superjson's annotation, which feed-go removes.
    expect(JSON.parse(body.input).meta).toEqual({ values: { period: ['undefined'] }, v: 1 });
  });

  it.each([
    ['a hand-back', () => handedBack('input-hubId'), 'fallback', 'input-hubId'],
    [
      'a feed-go without the endpoint',
      () => new Response('404', { status: 404 }),
      'not_found',
      undefined,
    ],
    ['another status', () => new Response('x', { status: 503 }), 'rejected', undefined],
    [
      'a 200 that is not a served answer',
      () => new Response('{}', { status: 200 }),
      'rejected',
      undefined,
    ],
    [
      'a served answer that does not decode',
      () => new Response('not json', { status: 200, headers: { 'x-feed-go-served': 'go' } }),
      'error',
      undefined,
    ],
    [
      'a served answer that is no page',
      () => new Response('{"json":null}', { status: 200, headers: { 'x-feed-go-served': 'go' } }),
      'error',
      undefined,
    ],
  ] as const)(
    "%s runs Node's resolver, whose value is seeded",
    async (_, answer, outcome, reason) => {
      const h = harness();
      h.fetchMock.mockResolvedValue(answer());
      const ssg = h.newSsg();
      await h.prefetch.prefetchImageInfinite({ ssg, req: anonReq, session: null, input: INPUT });
      expect(h.state.resolverCalls).toBe(1);
      expect(h.state.outcomes).toEqual([[outcome, reason]]);
      const data = ssg.queryClient.getQueryCache().getAll()[0].state.data as { pages: unknown[] };
      expect(data.pages).toEqual([h.state.resolverValue]);
    }
  );

  it("a call that fails or outlives the timeout runs Node's resolver", async () => {
    const h = harness({ timeoutMs: 20 });
    h.fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    // A call that only ends when its signal does.
    h.fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        })
    );
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.state.outcomes).toEqual([
      ['error', undefined],
      ['timeout', undefined],
    ]);
    expect(h.state.resolverCalls).toBe(2);
  });

  it('the flag is read per request: the user id, or an anonymous bucket; off runs Node alone', async () => {
    const h = harness();
    h.state.flag = false;
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: { user: { id: 4242 } as never },
      input: INPUT,
    });
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.state.entities).toEqual(['4242', 'anonymous-0']);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.state.outcomes).toEqual([
      ['flag_off', undefined],
      ['flag_off', undefined],
    ]);
    expect(h.state.resolverCalls).toBe(2);
  });

  it.each([
    [
      'an Authorization header',
      { ...anonReq, headers: { ...anonReq.headers, authorization: 'Bearer k' } },
    ],
    ['a ?token= on the page URL', { ...anonReq, url: '/models/1/x?token=k' }],
  ])("%s is never sent: Node's resolver", async (_, req) => {
    const h = harness();
    await h.prefetch.prefetchImageInfinite({ ssg: h.newSsg(), req, session: null, input: INPUT });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.state.entities).toEqual([]);
    expect(h.state.outcomes).toEqual([['skipped_credential', undefined]]);
    expect(h.state.resolverCalls).toBe(1);
  });
});

describe('bounds', () => {
  it('past FEED_GO_SSR_PREFETCH_MAX_IN_FLIGHT open calls, Node runs without asking (overload)', async () => {
    const h = harness({ maxInFlight: 1 });
    let answer!: (r: Response) => void;
    h.fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const first = h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    await vi.waitFor(() => expect(h.prefetch.inFlight()).toBe(1));
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(h.state.outcomes).toEqual([['overload', undefined]]);
    expect(h.state.resolverCalls).toBe(1);
    answer(served(page([1])));
    await first;
    expect(h.prefetch.inFlight()).toBe(0);
    expect(h.state.outcomes).toEqual([
      ['overload', undefined],
      ['served', undefined],
    ]);
  });

  it('the slot is given back when the call fails', async () => {
    const h = harness({ maxInFlight: 1 });
    h.fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.prefetch.inFlight()).toBe(0);
  });

  it('a bot-cache candidate is never served from feed-go, but can be a parity sample', async () => {
    const candidate = { ...anonReq, civBotCacheRoute: 'model' };
    const h = harness();
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: candidate,
      session: null,
      input: INPUT,
    });
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.state.outcomes).toEqual([['skipped_bot_cache', undefined]]);
    expect(h.state.resolverCalls).toBe(1);

    const p = harness({ parityRate: 1 });
    await p.prefetch.prefetchImageInfinite({
      ssg: p.newSsg(),
      req: candidate,
      session: null,
      input: INPUT,
    });
    expect(p.state.outcomes).toEqual([['parity', undefined]]);
    expect(p.state.shadow).toHaveLength(1);
  });
});

describe("parity (a shadow sample of Node's answer)", () => {
  it("seeds Node's value and hands it to the shadow sampler, whatever the flag; feed-go is not served from", async () => {
    const h = harness({ parityRate: 0.25 });
    h.state.flag = false;
    const ssg = h.newSsg();
    await h.prefetch.prefetchImageInfinite({ ssg, req: anonReq, session: null, input: INPUT });
    expect(h.state.resolverCalls).toBe(1);
    expect(h.fetchMock).not.toHaveBeenCalled(); // no serve call: the sample is the shadow's
    expect(h.state.entities).toEqual([]); // the rollout flag is not what takes a parity sample
    expect(h.state.outcomes).toEqual([['parity', undefined]]);
    const data = ssg.queryClient.getQueryCache().getAll()[0].state.data as { pages: unknown[] };
    expect(data.pages).toEqual([h.state.resolverValue]);
    expect(h.state.shadow).toHaveLength(1);
    const [sample] = h.state.shadow;
    expect(sample.input).toBe(JSON.stringify(superjson.serialize(INPUT)));
    expect(sample.value).toBe(h.state.resolverValue);
    expect(sample.sampledAt).toBe(0.25);
    expect(sample.req).toEqual({ headers: anonReq.headers, query: {} });
  });

  it('a prefetch the draw does not take is served as usual, and nothing is sampled', async () => {
    const h = harness({ parityRate: 0 });
    h.fetchMock.mockResolvedValue(served(page([1])));
    await h.prefetch.prefetchImageInfinite({
      ssg: h.newSsg(),
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(h.state.outcomes).toEqual([['served', undefined]]);
    expect(h.state.shadow).toEqual([]);
  });

  it("a sampler that throws never reaches the page: Node's value is still seeded", async () => {
    const h = harness({ parityRate: 1 });
    h.state.shadowThrows = true;
    const ssg = h.newSsg();
    await h.prefetch.prefetchImageInfinite({ ssg, req: anonReq, session: null, input: INPUT });
    const q = ssg.queryClient.getQueryCache().getAll()[0];
    expect(q.state.status).toBe('success');
    expect((q.state.data as { pages: unknown[] }).pages).toEqual([h.state.resolverValue]);
  });

  it('a credentialed request is not sampled either', async () => {
    const h = harness({ parityRate: 1 });
    const req = { ...anonReq, headers: { ...anonReq.headers, authorization: 'Bearer k' } };
    await h.prefetch.prefetchImageInfinite({ ssg: h.newSsg(), req, session: null, input: INPUT });
    expect(h.state.shadow).toEqual([]);
    expect(h.state.outcomes).toEqual([['skipped_credential', undefined]]);
  });
});
