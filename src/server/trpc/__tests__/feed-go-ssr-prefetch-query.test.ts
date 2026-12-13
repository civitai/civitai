/**
 * SSR prefetch via feed-go for a plain query (`prefetchQuery`, today `user.getCreator`): where it is
 * sent, which answers seed the dehydrated state and which run Node's resolver, and that a served
 * answer dehydrates exactly as Node's resolver's does under the helper's own query key.
 *
 * Driven through `createFeedGoSsrPrefetch` with injected flag / fetch and a real tRPC router +
 * `createServerSideHelpers`, so the key, the cached value and the dehydrate step are tRPC's and React
 * Query's own.
 */
import { createServerSideHelpers } from '@trpc/react-query/server';
import { initTRPC } from '@trpc/server';
import superjson from 'superjson';
import { describe, expect, it, vi } from 'vitest';
import type {
  FeedGoSsrCallOutcome,
  FeedGoSsrPrefetchOutcome,
} from '~/server/prom/feed-go-ssr-prefetch.metrics';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import {
  createFeedGoSsrPrefetch,
  SSR_QUERY_PROCEDURES,
  ssrServeUrl,
} from '~/server/trpc/feed-go-ssr-prefetch';

const INFINITE_URL = 'http://feed-go.test:9090/internal/serve/image.getInfinite';
const CREATOR_URL = 'http://feed-go.test:9090/internal/serve/user.getCreator';

/** A creator card with a Date and an explicit undefined: what superjson annotates and JSON alone loses. */
const card = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  username: `creator${id}`,
  createdAt: new Date(Date.UTC(2023, 3, 5, 6, 7, 8, 123)),
  image: undefined,
  stats: { downloadCountAllTime: 12345678901 },
  showcaseHat: null,
  excludeFromLeaderboards: false,
  excludeFromEventPoints: false,
  ...extra,
});

function harness() {
  const state = {
    resolverCalls: 0,
    resolverValue: card(101) as unknown,
    flags: { 'user.getCreator': true } as Record<string, boolean>,
    entities: [] as [string, string][],
    outcomes: [] as [FeedGoSsrPrefetchOutcome, string | undefined, string | undefined][],
    calls: [] as [FeedGoSsrCallOutcome, string | undefined][],
    infiniteFlagReads: 0,
  };
  const t = initTRPC.create({ transformer: superjson });
  const router = t.router({
    user: t.router({
      getCreator: t.procedure
        .input((raw: unknown) => raw as { id: number })
        .query(() => {
          state.resolverCalls++;
          return state.resolverValue;
        }),
    }),
  });
  const newSsg = () => createServerSideHelpers({ router, ctx: {}, transformer: superjson });
  const fetchMock = vi.fn<typeof fetch>();
  const prefetch = createFeedGoSsrPrefetch({
    config: { url: INFINITE_URL, timeoutMs: 1_000, parityRate: 1, maxInFlight: 16 },
    enabled: () => {
      state.infiniteFlagReads++;
      return true;
    },
    queryEnabled: (procedure, entity) => {
      state.entities.push([procedure, entity]);
      return state.flags[procedure] ?? false;
    },
    fetch: fetchMock,
    random: () => 0,
    record: (outcome, _req, reason, procedure) => state.outcomes.push([outcome, reason, procedure]),
    observeCall: (outcome, _req, _seconds, procedure) => state.calls.push([outcome, procedure]),
  });
  const run = (
    ssg: ReturnType<typeof newSsg>,
    req: typeof anonReq = anonReq,
    session: { user: never } | null = null
  ) =>
    prefetch.prefetchQuery({
      procedure: 'user.getCreator',
      queryClient: ssg.queryClient,
      helper: ssg.user.getCreator,
      req,
      session,
      input: INPUT,
    });
  return { state, newSsg, fetchMock, prefetch, run };
}

const INPUT = { id: 101 };

const anonReq = {
  url: '/models/1/x',
  headers: {
    host: 'civitai.example',
    cookie: '_ga=1; __Secure-civ-token=tok; theme=dark',
    'cf-ipcountry': 'DE',
  } as Record<string, string>,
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

function dehydrated(ssg: { dehydrate: () => unknown }) {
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

describe('the procedures and their flags', () => {
  it('user.getCreator is served behind its own flag, at its own endpoint beside image.getInfinite', () => {
    expect(SSR_QUERY_PROCEDURES).toEqual({
      'user.getCreator': 'feed-go-ssr-prefetch-user-creator',
      'hiddenPreferences.getHidden': 'feed-go-ssr-prefetch-hidden-prefs',
      'image.getGenerationData': 'feed-go-ssr-prefetch-generation-data',
    });
    // The flag names are Flipt's keys (created by name in the flipt repo): a rename here alone leaves
    // the code reading a flag that does not exist, so it would stay off.
    expect(FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_GENERATION_DATA).toBe(
      'feed-go-ssr-prefetch-generation-data'
    );
    expect(FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_USER_CREATOR).toBe(
      'feed-go-ssr-prefetch-user-creator'
    );
    expect(ssrServeUrl(INFINITE_URL, 'user.getCreator')).toBe(CREATOR_URL);
    expect(ssrServeUrl('https://feed-go.test/base/internal/serve/image.getInfinite', 'a.b')).toBe(
      'https://feed-go.test/internal/serve/a.b'
    );
  });
});

describe('user.getCreator', () => {
  it("seeds the state with feed-go's answer exactly as the same value from Node's resolver", async () => {
    const h = harness();
    const value = card(101, { links: [{ url: 'https://x.example.test', type: 'Social' }] });
    h.fetchMock.mockResolvedValue(served(value));
    const goSsg = h.newSsg();
    await h.run(goSsg);
    expect(h.state.resolverCalls).toBe(0);
    expect(h.state.outcomes).toEqual([['served', undefined, 'user.getCreator']]);
    expect(h.state.calls).toEqual([['served', 'user.getCreator']]);

    h.state.resolverValue = card(101, {
      links: [{ url: 'https://x.example.test', type: 'Social' }],
    });
    const nodeSsg = h.newSsg();
    await nodeSsg.user.getCreator.prefetch(INPUT);
    expect(h.state.resolverCalls).toBe(1);
    expect(dehydrated(goSsg)).toBe(dehydrated(nodeSsg));

    const q = goSsg.queryClient.getQueryCache().getAll()[0];
    expect(q.queryKey).toEqual([['user', 'getCreator'], { input: INPUT, type: 'query' }]);
    const data = q.state.data as ReturnType<typeof card>;
    expect(data.createdAt).toEqual(new Date(Date.UTC(2023, 3, 5, 6, 7, 8, 123)));
    expect(Object.prototype.hasOwnProperty.call(data, 'image')).toBe(true);
  });

  it("posts the input and the forwarded headers to the procedure's endpoint", async () => {
    const h = harness();
    h.fetchMock.mockResolvedValue(served(card(101)));
    await h.run(h.newSsg());
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(CREATOR_URL);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      input: '{"json":{"id":101}}',
      headers: { host: 'civitai.example', 'cf-ipcountry': 'DE', cookie: '__Secure-civ-token=tok' },
    });
  });

  it.each([
    [
      'a hand-back',
      () => handedBack('user-creator-cache-miss'),
      'fallback',
      'user-creator-cache-miss',
    ],
    [
      'a feed-go without the endpoint',
      () => new Response('404', { status: 404 }),
      'not_found',
      undefined,
    ],
    ['another status', () => new Response('x', { status: 503 }), 'rejected', undefined],
    [
      'a served answer that does not decode',
      () => new Response('not json', { status: 200, headers: { 'x-feed-go-served': 'go' } }),
      'error',
      undefined,
    ],
    [
      // The system user's card is null: Node's resolver answers it again (no object to seed).
      'a served null',
      () => served(null),
      'error',
      undefined,
    ],
  ] as const)(
    "%s runs Node's resolver, whose value is seeded",
    async (_, answer, outcome, reason) => {
      const h = harness();
      h.fetchMock.mockResolvedValue(answer());
      const ssg = h.newSsg();
      await h.run(ssg);
      expect(h.state.resolverCalls).toBe(1);
      expect(h.state.outcomes).toEqual([[outcome, reason, 'user.getCreator']]);
      expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(h.state.resolverValue);
    }
  );

  it("the procedure's own flag decides, per request entity; image.getInfinite's is not read", async () => {
    const h = harness();
    h.state.flags['user.getCreator'] = false;
    await h.run(h.newSsg(), anonReq, { user: { id: 4242 } as never });
    await h.run(h.newSsg());
    expect(h.state.entities).toEqual([
      ['user.getCreator', '4242'],
      ['user.getCreator', 'anonymous-0'],
    ]);
    expect(h.state.infiniteFlagReads).toBe(0);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.state.outcomes).toEqual([
      ['flag_off', undefined, 'user.getCreator'],
      ['flag_off', undefined, 'user.getCreator'],
    ]);
    expect(h.state.resolverCalls).toBe(2);
  });

  it('a credentialed request is never sent, and no parity sample is taken whatever the rate', async () => {
    const h = harness();
    const req = { ...anonReq, headers: { ...anonReq.headers, authorization: 'Bearer k' } };
    await h.run(h.newSsg(), req);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.state.outcomes).toEqual([['skipped_credential', undefined, 'user.getCreator']]);
    expect(h.state.resolverCalls).toBe(1);
  });

  it('a bot-cache candidate is served: the answer is the same for every viewer feed-go serves', async () => {
    const h = harness();
    h.fetchMock.mockResolvedValue(served(card(101)));
    await h.run(h.newSsg(), { ...anonReq, civBotCacheRoute: 'model' } as typeof anonReq);
    expect(h.state.outcomes).toEqual([['served', undefined, 'user.getCreator']]);
    expect(h.state.resolverCalls).toBe(0);
  });

  it("off (no URL): the helper's own prefetch, unchanged, and nothing is sent or counted", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const outcomes: unknown[] = [];
    const prefetch = createFeedGoSsrPrefetch({
      config: { url: undefined, timeoutMs: 1_000, parityRate: 0, maxInFlight: 16 },
      enabled: () => true,
      queryEnabled: () => true,
      fetch: fetchMock,
      record: (o) => outcomes.push(o),
    });
    const helper = { prefetch: vi.fn(async () => undefined), queryOptions: vi.fn() };
    const queryClient = { prefetchQuery: vi.fn(async () => undefined) };
    await prefetch.prefetchQuery({
      procedure: 'user.getCreator',
      queryClient,
      helper,
      req: anonReq,
      session: null,
      input: INPUT,
    });
    expect(helper.prefetch).toHaveBeenCalledWith(INPUT);
    expect(helper.queryOptions).not.toHaveBeenCalled();
    expect(queryClient.prefetchQuery).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
  });

  it('shares the in-flight bound with image.getInfinite (overload)', async () => {
    const h = harness();
    let answer!: (r: Response) => void;
    h.fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    const first = h.run(h.newSsg());
    await vi.waitFor(() => expect(h.prefetch.inFlight()).toBe(1));
    expect(h.prefetch.inFlight()).toBe(1);
    answer(served(card(101)));
    await first;
    expect(h.prefetch.inFlight()).toBe(0);
  });
});

describe('hiddenPreferences.getHidden (a procedure without input)', () => {
  const HIDDEN_URL = 'http://feed-go.test:9090/internal/serve/hiddenPreferences.getHidden';
  const hidden = () => ({
    hiddenImages: [{ id: 8001, hidden: true }],
    hiddenModels: [],
    hiddenModel3Ds: [],
    hiddenUsers: [{ id: 1, username: null, hidden: true }],
    hiddenTags: [{ id: 5, name: 'nudity', nsfwLevel: 4 }],
    blockedUsers: [],
    blockedByUsers: [],
  });

  function hiddenHarness(flag = true) {
    let resolverCalls = 0;
    const outcomes: unknown[] = [];
    const t = initTRPC.create({ transformer: superjson });
    const router = t.router({
      hiddenPreferences: t.router({
        getHidden: t.procedure.query(() => {
          resolverCalls++;
          return hidden();
        }),
      }),
    });
    const newSsg = () => createServerSideHelpers({ router, ctx: {}, transformer: superjson });
    const fetchMock = vi.fn<typeof fetch>();
    const prefetch = createFeedGoSsrPrefetch({
      config: { url: INFINITE_URL, timeoutMs: 1_000, parityRate: 0, maxInFlight: 16 },
      enabled: () => true,
      queryEnabled: (procedure) => procedure === 'hiddenPreferences.getHidden' && flag,
      fetch: fetchMock,
      random: () => 0,
      record: (outcome, _req, reason, procedure) => outcomes.push([outcome, reason, procedure]),
    });
    // What the pages call (prefetchHiddenPreferencesForSsr is this on the process instance).
    const run = (
      ssg: ReturnType<typeof newSsg>,
      opts: { session?: { user: never } | null; compact?: boolean } = {}
    ) =>
      prefetch.prefetchHiddenPreferences({
        ssg,
        req: anonReq,
        session: opts.session ?? null,
        features: { hiddenPrefsCompact: !!opts.compact },
      });
    return { newSsg, fetchMock, run, outcomes, prefetch, resolverCalls: () => resolverCalls };
  }

  it("sends an empty input, and seeds the answer as the page's own prefetch() would", async () => {
    const h = hiddenHarness();
    h.fetchMock.mockResolvedValue(served(hidden()));
    const goSsg = h.newSsg();
    await h.run(goSsg);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(HIDDEN_URL);
    const body = JSON.parse(String(init?.body));
    expect(body.input).toBe('');
    // The page's own viewer rides with it (signed out here), never taken from the page request.
    expect(body.headers['x-feed-go-ssr-viewer']).toBe('anon');
    expect(h.resolverCalls()).toBe(0);
    expect(h.outcomes).toEqual([['served', undefined, 'hiddenPreferences.getHidden']]);

    const nodeSsg = h.newSsg();
    await nodeSsg.hiddenPreferences.getHidden.prefetch();
    expect(dehydrated(goSsg)).toBe(dehydrated(nodeSsg));
    expect(goSsg.queryClient.getQueryCache().getAll()[0].queryKey).toEqual([
      ['hiddenPreferences', 'getHidden'],
      { type: 'query' },
    ]);
  });

  it("off: the helper's prefetch is called with no argument at all", async () => {
    const prefetch = createFeedGoSsrPrefetch({
      config: { url: undefined, timeoutMs: 1_000, parityRate: 0, maxInFlight: 16 },
      enabled: () => true,
      queryEnabled: () => true,
    });
    const helper = { prefetch: vi.fn(async () => undefined), queryOptions: vi.fn() };
    await prefetch.prefetchQuery({
      procedure: 'hiddenPreferences.getHidden',
      queryClient: { prefetchQuery: vi.fn(async () => undefined) },
      helper,
      req: anonReq,
      session: null,
      input: undefined,
    });
    expect(helper.prefetch).toHaveBeenCalledTimes(1);
    expect(helper.prefetch.mock.calls[0]).toEqual([]);
  });

  it("names the wire shape from the request's own features: compact on asks for compact, off for legacy", async () => {
    for (const [compact, shape] of [
      [true, 'compact'],
      [false, 'legacy'],
    ] as const) {
      const h = hiddenHarness();
      h.fetchMock.mockResolvedValue(served(hidden()));
      await h.run(h.newSsg(), { compact });
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(h.fetchMock.mock.calls[0][1]?.body));
      expect(body.headers['x-feed-go-ssr-hidden-prefs-shape']).toBe(shape);
      expect(h.resolverCalls()).toBe(0);
      expect(h.outcomes).toEqual([['served', undefined, 'hiddenPreferences.getHidden']]);
    }
  });

  it('a page-request shape header is never forwarded; the page writes its own', async () => {
    const h = hiddenHarness();
    h.fetchMock.mockResolvedValue(served(hidden()));
    await h.prefetch.prefetchHiddenPreferences({
      ssg: h.newSsg(),
      req: {
        ...anonReq,
        headers: { ...anonReq.headers, 'x-feed-go-ssr-hidden-prefs-shape': 'compact' },
      },
      session: null,
      features: { hiddenPrefsCompact: false },
    });
    const body = JSON.parse(String(h.fetchMock.mock.calls[0][1]?.body));
    expect(body.headers['x-feed-go-ssr-hidden-prefs-shape']).toBe('legacy');
  });

  it('a signed-in page sends its own user id as the viewer', async () => {
    const h = hiddenHarness();
    h.fetchMock.mockResolvedValue(served(hidden()));
    await h.run(h.newSsg(), { session: { user: { id: 4271 } as never } });
    const body = JSON.parse(String(h.fetchMock.mock.calls[0][1]?.body));
    expect(body.headers['x-feed-go-ssr-viewer']).toBe('4271');
    expect(h.outcomes).toEqual([['served', undefined, 'hiddenPreferences.getHidden']]);
  });

  it('a page viewer header on the page request is never forwarded; the page writes its own', async () => {
    const h = hiddenHarness();
    h.fetchMock.mockResolvedValue(served(hidden()));
    const ssg = h.newSsg();
    await h.prefetch.prefetchHiddenPreferences({
      ssg,
      req: { ...anonReq, headers: { ...anonReq.headers, 'x-feed-go-ssr-viewer': '999' } },
      session: null,
      features: {},
    });
    const body = JSON.parse(String(h.fetchMock.mock.calls[0][1]?.body));
    expect(body.headers['x-feed-go-ssr-viewer']).toBe('anon');
  });

  it("a hand-back runs Node's resolver", async () => {
    const h = hiddenHarness();
    h.fetchMock.mockResolvedValue(handedBack('hidden-prefs-field-miss'));
    const ssg = h.newSsg();
    await h.run(ssg);
    expect(h.resolverCalls()).toBe(1);
    expect(h.outcomes).toEqual([
      ['fallback', 'hidden-prefs-field-miss', 'hiddenPreferences.getHidden'],
    ]);
    expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(hidden());
  });
});

describe('image.getGenerationData (the image page, viewer-gated)', () => {
  const GEN_URL = 'http://feed-go.test:9090/internal/serve/image.getGenerationData';
  const genData = () => ({
    type: 'image',
    onSite: false,
    process: 'txt2img',
    meta: { prompt: 'a lighthouse', seed: 1234567890123, steps: 30 },
    displayKeys: undefined,
    resources: [{ imageId: 9, modelId: 1, strength: 0.8 }],
    tools: [],
    techniques: [],
    external: undefined,
    canRemix: true,
    remixOfId: undefined,
    remixOfIds: [],
  });
  const signedIn = { user: { id: 4271, isModerator: false } as never };

  function genHarness(opts: { flag?: boolean; maxInFlight?: number } = {}) {
    let resolverCalls = 0;
    const outcomes: unknown[] = [];
    const served: unknown[] = [];
    const t = initTRPC.create({ transformer: superjson });
    const router = t.router({
      image: t.router({
        getGenerationData: t.procedure
          .input((raw: unknown) => raw as { id: number })
          .query(() => {
            resolverCalls++;
            return genData();
          }),
      }),
      hiddenPreferences: t.router({ getHidden: t.procedure.query(() => ({ hiddenImages: [] })) }),
    });
    const newSsg = () => createServerSideHelpers({ router, ctx: {}, transformer: superjson });
    const fetchMock = vi.fn<typeof fetch>();
    const flagReads: [string, string][] = [];
    const prefetch = createFeedGoSsrPrefetch({
      config: {
        url: INFINITE_URL,
        timeoutMs: 1_000,
        parityRate: 1,
        maxInFlight: opts.maxInFlight ?? 16,
      },
      enabled: () => true,
      queryEnabled: (procedure, entity) => {
        flagReads.push([procedure, entity]);
        if (procedure === 'hiddenPreferences.getHidden') return true;
        return procedure === 'image.getGenerationData' && (opts.flag ?? true);
      },
      fetch: fetchMock,
      random: () => 0,
      record: (outcome, _req, reason, procedure) => outcomes.push([outcome, reason, procedure]),
    });
    const run = (
      ssg: ReturnType<typeof newSsg>,
      session: { user: never } | null = signedIn,
      req: typeof anonReq = anonReq
    ) =>
      prefetch.prefetchGenerationData({
        ssg,
        req,
        session,
        input: { id: 9 },
        onServed: () => served.push('onServed'),
      });
    return {
      newSsg,
      fetchMock,
      run,
      outcomes,
      served,
      flagReads,
      prefetch,
      resolverCalls: () => resolverCalls,
    };
  }

  it("seeds feed-go's answer exactly as Node's resolver's own prefetch, under the helper's key", async () => {
    const h = genHarness();
    h.fetchMock.mockResolvedValue(served(genData()));
    const goSsg = h.newSsg();
    await h.run(goSsg);
    expect(h.resolverCalls()).toBe(0);
    expect(h.outcomes).toEqual([['served', undefined, 'image.getGenerationData']]);
    expect(h.served).toEqual(['onServed']);

    const nodeSsg = h.newSsg();
    await nodeSsg.image.getGenerationData.prefetch({ id: 9 });
    expect(h.resolverCalls()).toBe(1);
    expect(dehydrated(goSsg)).toBe(dehydrated(nodeSsg));
    const q = goSsg.queryClient.getQueryCache().getAll()[0];
    expect(q.queryKey).toEqual([
      ['image', 'getGenerationData'],
      { input: { id: 9 }, type: 'query' },
    ]);
    // superjson's explicit undefined survives (what JSON alone would drop).
    expect(Object.prototype.hasOwnProperty.call(q.state.data, 'displayKeys')).toBe(true);
  });

  it("posts the input, the forwarded headers and the page's own viewer to its endpoint", async () => {
    const h = genHarness();
    h.fetchMock.mockResolvedValue(served(genData()));
    // A viewer header on the page request is never forwarded: the page writes its own.
    await h.run(h.newSsg(), signedIn, {
      ...anonReq,
      headers: { ...anonReq.headers, 'x-feed-go-ssr-viewer': '999' },
    });
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(GEN_URL);
    expect(JSON.parse(String(init?.body))).toEqual({
      input: '{"json":{"id":9}}',
      headers: {
        host: 'civitai.example',
        'cf-ipcountry': 'DE',
        cookie: '__Secure-civ-token=tok',
        'x-feed-go-ssr-viewer': '4271',
      },
    });
    expect(h.flagReads).toEqual([['image.getGenerationData', '4271']]);
  });

  it.each([
    ['signed out', null],
    ['a moderator', { user: { id: 5, isModerator: true } as never }],
  ] as const)(
    "%s is never sent (feed-go only hands it back): Node's resolver, skipped_viewer",
    async (_, session) => {
      const h = genHarness();
      const ssg = h.newSsg();
      await h.run(ssg, session);
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.outcomes).toEqual([['skipped_viewer', undefined, 'image.getGenerationData']]);
      expect(h.resolverCalls()).toBe(1);
      expect(h.served).toEqual([]);
      expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(genData());
    }
  );

  it('the flag is read first: outside the rollout it is flag_off, whoever the viewer', async () => {
    const h = genHarness({ flag: false });
    await h.run(h.newSsg(), null);
    await h.run(h.newSsg(), signedIn);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([
      ['flag_off', undefined, 'image.getGenerationData'],
      ['flag_off', undefined, 'image.getGenerationData'],
    ]);
    expect(h.resolverCalls()).toBe(2);
  });

  it.each([
    [
      'an on-site hand-back',
      () => handedBack('generation-data-on-site'),
      'fallback',
      'generation-data-on-site',
    ],
    [
      'a viewer hand-back',
      () => handedBack('generation-data-ssr-viewer'),
      'fallback',
      'generation-data-ssr-viewer',
    ],
    [
      'a feed-go without the endpoint',
      () => new Response('404', { status: 404 }),
      'not_found',
      undefined,
    ],
    ['another status', () => new Response('x', { status: 503 }), 'rejected', undefined],
    [
      'a served answer that does not decode',
      () => new Response('not json', { status: 200, headers: { 'x-feed-go-served': 'go' } }),
      'error',
      undefined,
    ],
  ] as const)(
    "%s runs Node's resolver, whose value is seeded, and the served effect does not run",
    async (_, answer, outcome, reason) => {
      const h = genHarness();
      h.fetchMock.mockResolvedValue(answer());
      const ssg = h.newSsg();
      await h.run(ssg);
      expect(h.resolverCalls()).toBe(1);
      expect(h.outcomes).toEqual([[outcome, reason, 'image.getGenerationData']]);
      expect(h.served).toEqual([]);
      expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(genData());
    }
  );

  it.each([
    ['a timeout', Object.assign(new Error('t'), { name: 'TimeoutError' }), 'timeout'],
    ['an abort', Object.assign(new Error('a'), { name: 'AbortError' }), 'timeout'],
    ['a failed call', new Error('ECONNREFUSED'), 'error'],
  ] as const)("%s runs Node's resolver", async (_, err, outcome) => {
    const h = genHarness();
    h.fetchMock.mockRejectedValue(err);
    const ssg = h.newSsg();
    await h.run(ssg);
    expect(h.resolverCalls()).toBe(1);
    expect(h.outcomes).toEqual([[outcome, undefined, 'image.getGenerationData']]);
    expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(genData());
  });

  it('a credentialed request is never sent', async () => {
    const h = genHarness();
    const req = { ...anonReq, headers: { ...anonReq.headers, authorization: 'Bearer k' } };
    await h.run(h.newSsg(), signedIn, req);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([['skipped_credential', undefined, 'image.getGenerationData']]);
    expect(h.resolverCalls()).toBe(1);
  });

  it('shares the per-process in-flight cap with the other SSR prefetches (overload)', async () => {
    const h = genHarness({ maxInFlight: 1 });
    let answer!: (r: Response) => void;
    h.fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (answer = r)));
    // A hidden-preferences prefetch holds the process's one slot.
    const held = h.prefetch.prefetchHiddenPreferences({
      ssg: h.newSsg(),
      req: anonReq,
      session: signedIn,
      features: {},
    });
    await vi.waitFor(() => expect(h.prefetch.inFlight()).toBe(1));
    const ssg = h.newSsg();
    await h.run(ssg);
    expect(h.outcomes).toContainEqual(['overload', undefined, 'image.getGenerationData']);
    expect(h.resolverCalls()).toBe(1);
    expect(ssg.queryClient.getQueryCache().getAll()[0].state.data).toEqual(genData());
    answer(served({ hiddenImages: [] }));
    await held;
    expect(h.prefetch.inFlight()).toBe(0);
  });

  it("off (no URL): the helper's own prefetch, unchanged, and nothing is counted", async () => {
    const outcomes: unknown[] = [];
    const prefetch = createFeedGoSsrPrefetch({
      config: { url: undefined, timeoutMs: 1_000, parityRate: 0, maxInFlight: 16 },
      enabled: () => true,
      queryEnabled: () => true,
      record: (o) => outcomes.push(o),
    });
    const helper = { prefetch: vi.fn(async () => undefined), queryOptions: vi.fn() };
    await prefetch.prefetchGenerationData({
      ssg: { queryClient: { prefetchQuery: vi.fn() }, image: { getGenerationData: helper } },
      req: anonReq,
      session: null,
      input: { id: 9 },
    });
    expect(helper.prefetch).toHaveBeenCalledWith({ id: 9 });
    expect(helper.queryOptions).not.toHaveBeenCalled();
    expect(outcomes).toEqual([]);
  });
});
