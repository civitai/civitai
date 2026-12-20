/**
 * The feed-go shadow sampler (`~/server/trpc/feed-go-shadow`): which requests are sampled, what
 * is forwarded (and what is not), the in-flight bound, and that every failure is swallowed into
 * an outcome instead of reaching the request.
 *
 * Driven through `createFeedGoShadow` with injected flag / random / fetch / schedule, so each case
 * pins one decision. The end-to-end path through the real route and transformer is
 * `src/server/__tests__/trpc-feed-go-shadow.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import superjson from 'superjson';
import { describe, expect, it, vi } from 'vitest';
import {
  createFeedGoShadow,
  FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH,
  FEED_GO_COMPARED_RESPONSE_HEADERS,
  pickShadowHeaders,
  pickShadowResponseHeaders,
  readFeedGoShadowConfig,
  SHADOW_DEFAULT_MAX_IN_FLIGHT,
  SHADOW_DEFAULT_MAX_PER_SECOND,
  SHADOW_DEFAULT_TIMEOUT_MS,
  type FeedGoShadowConfig,
} from '~/server/trpc/feed-go-shadow';
import { pickSessionCookies } from '~/server/utils/session-cookies';
import { FEED_GO_SHADOW_ENDPOINTS } from '~/server/prom/feed-go-shadow.metrics';

// The default route here is model.getAssociatedResourcesCardData: image.getImagesAsPostsInfinite,
// the default before, is not mirrored (its Node implementation is deleted).
const URL_ = 'http://feed-go.test:9090/internal/shadow/model.getAssociatedResourcesCardData';
const INF_URL = 'http://feed-go.test:9090/internal/shadow/image.getInfinite';
const ASSOC_URL = 'http://feed-go.test:9090/internal/shadow/model.getAssociatedResourcesCardData';
const INPUT = '{"json":{"modelId":7,"limit":50},"meta":{"values":{"cursor":["undefined"]}}}';

function config(overrides: Partial<FeedGoShadowConfig> = {}): FeedGoShadowConfig {
  return {
    infiniteUrl: INF_URL,
    modelAssociatedUrl: URL_,
    rate: 1,
    timeoutMs: 500,
    maxInFlight: 4,
    maxPerSecond: 1000,
    probeInfiniteUrl: undefined,
    probeRate: 0,
    ...overrides,
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    method: 'GET',
    headers: { host: 'civitai.com' },
    query: { trpc: 'model.getAssociatedResourcesCardData', input: INPUT },
    ...overrides,
  } as {
    method?: string;
    headers: Record<string, string | string[] | undefined>;
    query: Partial<Record<string, string | string[]>>;
  };
}

/** A sampler whose scheduled sends run only when `flush()` is called. */
function harness(
  opts: {
    config?: Partial<FeedGoShadowConfig>;
    /** The `feed-go-shadow-infinite` flag (default OFF here, as in production). */
    infinite?: boolean;
    /**
     * The `feed-go-shadow-model-associated` flag: the default route here (`request()`), so default
     * ON.
     */
    associated?: boolean;
    random?: number;
    fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
    now?: () => number;
  } = {}
) {
  const outcomes: string[] = [];
  const endpoints: string[] = [];
  const encodes: Array<{ seconds: number; bytes: number }> = [];
  const queued: Array<() => void> = [];
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    opts.fetchImpl ?? (async () => new Response(null, { status: 202 }))
  );
  const shadow = createFeedGoShadow({
    config: config(opts.config),
    enabledInfinite: () => opts.infinite ?? false,
    enabledModelAssociated: () => opts.associated ?? true,
    random: () => opts.random ?? 0,
    fetch: fetchMock as unknown as typeof fetch,
    record: (o, endpoint) => {
      outcomes.push(o);
      endpoints.push(endpoint);
    },
    recordEncode: (seconds, bytes) => void encodes.push({ seconds, bytes }),
    now: opts.now ?? (() => 0),
    schedule: (fn) => void queued.push(fn),
  });
  const flush = async () => {
    while (queued.length) queued.shift()!();
    // Let the fetch promise chain settle.
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return { shadow, outcomes, endpoints, encodes, fetchMock, flush, queued };
}

/** Run one request through begin → handler (serializing `written`) → finish. */
function serve(
  h: ReturnType<typeof harness>,
  req = request(),
  {
    status = 200,
    data = { items: [] },
    written = superjson.serialize(data),
    devalue = false,
  }: {
    status?: number;
    data?: Parameters<typeof superjson.serialize>[0];
    // What the transformer wrote: a superjson envelope, or a devalue string.
    written?: unknown;
    devalue?: boolean;
  } = {}
) {
  const sample = h.shadow.begin(req);
  h.shadow.run(sample, () => h.shadow.capture(data, written, devalue));
  if (sample) h.shadow.finish(sample, status);
  return sample;
}

describe('readFeedGoShadowConfig', () => {
  it('is disabled with no URL, and defaults to rate 0', () => {
    expect(readFeedGoShadowConfig({})).toEqual({
      infiniteUrl: undefined,
      modelAssociatedUrl: undefined,
      rate: 0,
      timeoutMs: SHADOW_DEFAULT_TIMEOUT_MS,
      maxInFlight: SHADOW_DEFAULT_MAX_IN_FLIGHT,
      maxPerSecond: SHADOW_DEFAULT_MAX_PER_SECOND,
      probeInfiniteUrl: undefined,
      probeRate: 0,
      corpusOnlyRate: 0,
    });
  });

  it('appends the compare path to the base URL', () => {
    const c = readFeedGoShadowConfig({
      FEED_GO_SHADOW_URL: 'http://feed-go.internal.test:9090',
      FEED_GO_SHADOW_SAMPLE_RATE: '0.25',
      FEED_GO_SHADOW_TIMEOUT_MS: '750',
      FEED_GO_SHADOW_MAX_IN_FLIGHT: '3',
      FEED_GO_SHADOW_MAX_PER_SECOND: '2.5',
      FEED_GO_GOFIRST_PROBE_SAMPLE_RATE: '0.5',
    });
    expect(c).toEqual({
      infiniteUrl: 'http://feed-go.internal.test:9090/internal/shadow/image.getInfinite',
      modelAssociatedUrl:
        'http://feed-go.internal.test:9090/internal/shadow/model.getAssociatedResourcesCardData',
      rate: 0.25,
      timeoutMs: 750,
      maxInFlight: 3,
      maxPerSecond: 2.5,
      probeInfiniteUrl: 'http://feed-go.internal.test:9090/internal/probe/image.getInfinite',
      probeRate: 0.5,
      corpusOnlyRate: 0,
    });
  });

  it('reads FEED_GO_SHADOW_CORPUS_ONLY_RATE: unset and junk are 0 (off), a number is clamped to [0, 1]', () => {
    for (const [value, want] of [
      [undefined, 0],
      ['', 0],
      ['on', 0],
      ['-0.5', 0],
      ['0.125', 0.125],
      ['3', 1],
    ] as const) {
      expect(
        readFeedGoShadowConfig({ FEED_GO_SHADOW_CORPUS_ONLY_RATE: value }).corpusOnlyRate
      ).toBe(want);
    }
  });

  it('rejects a non-http URL and clamps out-of-range numbers', () => {
    const c = readFeedGoShadowConfig({
      FEED_GO_SHADOW_URL: 'redis://x:1',
      FEED_GO_SHADOW_SAMPLE_RATE: '7',
      FEED_GO_SHADOW_TIMEOUT_MS: '999999',
      FEED_GO_SHADOW_MAX_IN_FLIGHT: '-2',
      FEED_GO_SHADOW_MAX_PER_SECOND: '0',
    });
    expect(c.infiniteUrl).toBeUndefined();
    expect(c.modelAssociatedUrl).toBeUndefined();
    expect(c.rate).toBe(1);
    expect(c.timeoutMs).toBe(10_000);
    expect(c.maxInFlight).toBe(1);
    expect(c.maxPerSecond).toBe(0.1);
    expect(
      readFeedGoShadowConfig({ FEED_GO_SHADOW_URL: 'not a url' }).modelAssociatedUrl
    ).toBeUndefined();
    expect(readFeedGoShadowConfig({ FEED_GO_SHADOW_SAMPLE_RATE: 'abc' }).rate).toBe(0);
    expect(readFeedGoShadowConfig({ FEED_GO_GOFIRST_PROBE_SAMPLE_RATE: '3' }).probeRate).toBe(1);
  });
});

describe('pickSessionCookies / pickShadowHeaders', () => {
  it('keeps only the session cookies, in order, with their exact values', () => {
    expect(
      pickSessionCookies(
        '_ga=GA1.2.3; __Secure-civ-token=a.b.c; theme=dark; __Host-civ-token=d.e.f; civ-device=x'
      )
    ).toBe('__Secure-civ-token=a.b.c; __Host-civ-token=d.e.f');
    expect(pickSessionCookies('civ-token=plain')).toBe('civ-token=plain');
    // A name that merely contains the session name is not a session cookie.
    expect(pickSessionCookies('xciv-token=1; civ-token-old=2; __Secure-civitai-token=3')).toBe(
      undefined
    );
    expect(pickSessionCookies(undefined)).toBeUndefined();
  });

  it('forwards exactly the headers the answer depends on', () => {
    const headers = pickShadowHeaders(
      request({
        headers: {
          host: 'civitai.green',
          cookie: 'a=1; __Secure-civ-token=tok',
          'cf-ipcountry': 'GB',
          'cf-region-code': 'ENG',
          'x-isuk': 'true',
          'x-civitai-verified-bot': 'googlebot',
          authorization: 'Bearer SECRET-KEY',
          'user-agent': 'Mozilla',
          'x-forwarded-for': '203.0.113.9',
          'x-client-version': '5.0.1',
        },
      })
    );
    expect(headers).toEqual({
      host: 'civitai.green',
      cookie: '__Secure-civ-token=tok',
      'cf-ipcountry': 'GB',
      'cf-region-code': 'ENG',
      'x-isuk': 'true',
      'x-civitai-verified-bot': 'googlebot',
      // Presence only: the credential itself never leaves the pod.
      authorization: 'present',
    });
    expect(JSON.stringify(headers)).not.toContain('SECRET-KEY');
  });

  it('marks a ?token= credential as present too, and omits absent headers', () => {
    expect(pickShadowHeaders(request({ headers: {}, query: { token: 'abc' } }))).toEqual({
      authorization: 'present',
    });
    expect(pickShadowHeaders(request({ headers: { cookie: 'theme=dark' } }))).toEqual({});
  });
});

describe('pickShadowResponseHeaders', () => {
  it('keeps only the compared headers, lowercased, Set-Cookie as presence, each bounded', () => {
    expect(
      pickShadowResponseHeaders({
        'Cache-Control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=30',
        vary: ['Accept-Encoding', 'Cookie'],
        'cache-tag': 'images, user-1',
        'set-cookie': ['session=secret-value; HttpOnly'],
        'x-update-required': 'true',
        'x-handled-by': 'pod-a',
        'content-length': 123,
        'x-ratelimit-remaining': '9',
      })
    ).toEqual({
      'cache-control': 'public, max-age=60, s-maxage=60, stale-while-revalidate=30',
      vary: 'Accept-Encoding, Cookie',
      'cache-tag': 'images, user-1',
      'set-cookie': 'present',
      'x-update-required': 'true',
    });
    expect(pickShadowResponseHeaders({ 'cache-tag': 'x'.repeat(5000) })['cache-tag']).toHaveLength(
      1024
    );
    expect(pickShadowResponseHeaders({})).toEqual({});
  });

  it('an empty Set-Cookie (no cookie) is absent, not present', () => {
    expect(pickShadowResponseHeaders({ 'set-cookie': [] })).toEqual({});
    expect(pickShadowResponseHeaders({ 'set-cookie': '' })).toEqual({});
    expect(pickShadowResponseHeaders({ 'set-cookie': ['a=1'], vary: [] })).toEqual({
      'set-cookie': 'present',
    });
  });
});

describe('createFeedGoShadow — response headers', () => {
  it('posts the compared response headers the route passes to finish, and no status', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    const data = { items: [] };
    h.shadow.run(sample, () => h.shadow.capture(data, superjson.serialize(data), false));
    h.shadow.finish(sample, 200, {
      getHeaders: () => ({
        'cache-control': 'max-age=0, private, no-cache',
        'set-cookie': 'a=secret',
        'x-handled-by': 'pod-a',
      }),
    });
    await h.flush();
    const body = JSON.parse(h.fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('status');
    expect(body.responseHeaders).toEqual({
      'cache-control': 'max-age=0, private, no-cache',
      'set-cookie': 'present',
    });
    // The cookie's value never leaves the process.
    expect(h.fetchMock.mock.calls[0][1].body as string).not.toContain('secret');
  });

  it('omits responseHeaders for a response without getHeaders (a test double), and still sends', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    const data = { items: [] };
    h.shadow.run(sample, () => h.shadow.capture(data, superjson.serialize(data), false));
    h.shadow.finish(sample, 200, {});
    await h.flush();
    const body = JSON.parse(h.fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('responseHeaders');
    expect(h.outcomes).toEqual(['sent']);
  });

  it('records skipped_headers, sends nothing and frees the slot when getHeaders throws', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    const data = { items: [] };
    h.shadow.run(sample, () => h.shadow.capture(data, superjson.serialize(data), false));
    expect(h.shadow.inFlight()).toBe(1);
    h.shadow.finish(sample, 200, {
      getHeaders: () => {
        throw new Error('headers gone');
      },
    });
    await h.flush();
    expect(h.outcomes).toEqual(['skipped_headers']);
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('omits responseHeaders when the route passes none', async () => {
    const h = harness();
    serve(h);
    await h.flush();
    const body = JSON.parse(h.fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('responseHeaders');
  });
});

describe('createFeedGoShadow — sampling decision', () => {
  it('samples a GET of the procedure and POSTs input, headers and the written envelope', async () => {
    const h = harness();
    const data = { items: [{ id: 1, createdAt: new Date('2026-01-02T00:00:00.000Z') }] };
    const written = superjson.serialize(data);
    serve(h, request({ headers: { host: 'civitai.com', cookie: '__Secure-civ-token=t; x=y' } }), {
      data,
      written,
    });
    // Nothing is sent on the request path: only once the scheduled send runs.
    expect(h.fetchMock).not.toHaveBeenCalled();
    await h.flush();

    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(URL_);
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(init.body as string)).toEqual({
      input: INPUT,
      headers: { host: 'civitai.com', cookie: '__Secure-civ-token=t' },
      node: JSON.parse(JSON.stringify(written)),
      sampleRate: 1,
    });
    expect(h.outcomes).toEqual(['sent']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it.each([
    ['flag off', { associated: false }, request()],
    ['no URL', { config: { modelAssociatedUrl: undefined } }, request()],
    ['rate 0', { config: { rate: 0 } }, request()],
    ['not sampled (random >= rate)', { config: { rate: 0.3 }, random: 0.3 }, request()],
    ['POST (methodOverride)', {}, request({ method: 'POST' })],
    // image.getInfinite with its own flag off (another route's flag does not sample it).
    ['another procedure', {}, request({ query: { trpc: 'image.getInfinite', input: INPUT } })],
    // model.getAll: its Node implementation is deleted (it forwards to the Go feed service), so it is
    // never mirrored, whatever flag is on.
    [
      'model.getAll, every flag on',
      { infinite: true, associated: true },
      request({ query: { trpc: 'model.getAll', input: INPUT } }),
    ],
    [
      'model.getAssociatedResourcesCardData, its flag off',
      { infinite: true, associated: false },
      request({ query: { trpc: 'model.getAssociatedResourcesCardData', input: INPUT } }),
    ],
    [
      'model.getAssociatedResourcesCardData with no URL',
      { associated: true, config: { modelAssociatedUrl: undefined } },
      request({ query: { trpc: 'model.getAssociatedResourcesCardData', input: INPUT } }),
    ],
    [
      'model.getAssociatedResourcesCardData batched',
      { associated: true },
      request({
        query: { trpc: 'model.getAssociatedResourcesCardData', batch: '1', input: INPUT },
      }),
    ],
    [
      'an unmirrored procedure',
      { infinite: true },
      request({ query: { trpc: 'image.get', input: INPUT } }),
    ],
    [
      'image.getInfinite with no URL',
      { infinite: true, config: { infiniteUrl: undefined } },
      request({ query: { trpc: 'image.getInfinite', input: INPUT } }),
    ],
    [
      'a batch',
      {},
      request({
        query: { trpc: 'model.getAssociatedResourcesCardData', batch: '1', input: INPUT },
      }),
    ],
    [
      'a multi-procedure path',
      {},
      request({
        query: { trpc: 'model.getAssociatedResourcesCardData,user.getCreator', input: INPUT },
      }),
    ],
    // feed-go's serve-side parity replay of a request it served (feed-go-parity-replay.ts), on each
    // mirrored procedure with its flag on: feed-go compares it itself.
    [
      'a feed-go parity replay',
      {},
      request({ headers: { host: 'civitai.com', 'x-feed-go-parity-replay': '1' } }),
    ],
    [
      'a feed-go parity replay of image.getInfinite',
      { infinite: true },
      request({
        headers: { host: 'civitai.com', 'x-feed-go-parity-replay': '1' },
        query: { trpc: 'image.getInfinite', input: INPUT },
      }),
    ],
  ])('does not sample: %s', async (_name, opts, req) => {
    const h = harness(opts as Parameters<typeof harness>[0]);
    expect(serve(h, req)).toBeUndefined();
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([]);
  });

  // A procedure name is attacker-chosen: a route must be an own key of the route table, never one
  // inherited through a (polluted) prototype. The inherited route here is complete (URL, flag on),
  // so only the own-key check stands between it and a sample.
  it('does not sample a route inherited through the prototype', async () => {
    const key = 'polluted.procedure';
    Object.defineProperty(Object.prototype, key, {
      value: { endpoint: 'infinite', url: INF_URL, enabled: () => true },
      configurable: true,
    });
    try {
      const h = harness({ infinite: true, associated: true });
      expect(serve(h, request({ query: { trpc: key, input: INPUT } }))).toBeUndefined();
      await h.flush();
      expect(h.fetchMock).not.toHaveBeenCalled();
      expect(h.outcomes).toEqual([]);
    } finally {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it('samples model.getAssociatedResourcesCardData under its own flag and posts it to its own path', async () => {
    const h = harness({ associated: true });
    const input = '{"json":{"fromId":9001,"type":"Suggested","browsingLevel":1}}';
    const data = [{ resourceType: 'model', id: 5001, sponsored: false }];
    const written = superjson.serialize(data);
    const sample = serve(
      h,
      request({ query: { trpc: 'model.getAssociatedResourcesCardData', input } }),
      { data, written }
    );
    expect(sample?.endpoint).toBe('model-associated');
    await h.flush();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(ASSOC_URL);
    expect(url.endsWith(FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH)).toBe(true);
    expect(JSON.parse(init.body as string)).toEqual({
      input,
      headers: { host: 'civitai.com' },
      node: JSON.parse(JSON.stringify(written)),
      sampleRate: 1,
    });
    expect(h.outcomes).toEqual(['sent']);
    expect(h.endpoints).toEqual(['model-associated']);
  });

  it('model.getAll is never sampled, while model.getAssociatedResourcesCardData is under its own flag', () => {
    const assoc = request({
      query: { trpc: 'model.getAssociatedResourcesCardData', input: INPUT },
    });
    const getAll = request({ query: { trpc: 'model.getAll', input: INPUT } });
    const every = harness({ infinite: true, associated: true });
    expect(every.shadow.begin(getAll)).toBeUndefined();
    expect(every.shadow.begin(assoc)?.endpoint).toBe('model-associated');
  });

  it('samples a fraction: random below the rate is sampled, at the rate is not', () => {
    expect(harness({ config: { rate: 0.3 }, random: 0.29 }).shadow.begin(request())).toBeDefined();
    expect(harness({ config: { rate: 0.3 }, random: 0.3 }).shadow.begin(request())).toBeUndefined();
  });
});

describe('createFeedGoShadow — never on the user path', () => {
  it('drops a sample beyond maxInFlight, and frees the slot when the POST settles', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      config: { maxInFlight: 2 },
      fetchImpl: async () => {
        await gate;
        return new Response(null, { status: 202 });
      },
    });
    expect(serve(h)).toBeDefined();
    expect(serve(h)).toBeDefined();
    expect(h.shadow.inFlight()).toBe(2);
    expect(serve(h)).toBeUndefined();
    expect(h.outcomes).toEqual(['dropped_overload']);

    await h.flush();
    expect(h.fetchMock).toHaveBeenCalledTimes(2);
    expect(h.shadow.inFlight()).toBe(2);
    release();
    await h.flush();
    expect(h.shadow.inFlight()).toBe(0);
    expect(h.outcomes).toEqual(['dropped_overload', 'sent', 'sent']);
    expect(serve(h)).toBeDefined();
  });

  it('caps samples per second whatever the in-flight count (encode work is on the event loop)', async () => {
    let t = 0;
    // feed-go answers instantly, so the in-flight cap never binds: only the budget can.
    const h = harness({ config: { maxPerSecond: 3, maxInFlight: 100 }, now: () => t });
    for (let i = 0; i < 3; i++) {
      expect(serve(h)).toBeDefined();
      await h.flush();
    }
    expect(h.shadow.inFlight()).toBe(0);
    expect(serve(h)).toBeUndefined();
    expect(h.outcomes).toEqual(['sent', 'sent', 'sent', 'dropped_rate_limit']);
    // A third of a second refills one token (3/s), and no more than one.
    t = 334;
    expect(serve(h)).toBeDefined();
    expect(serve(h)).toBeUndefined();
    // A long idle refills to one second's worth, never beyond it.
    t = 60_000;
    await h.flush();
    expect([serve(h), serve(h), serve(h), serve(h)].filter(Boolean)).toHaveLength(3);
    expect(h.fetchMock).toHaveBeenCalledTimes(4);
  });

  // feed-go's eval capture weighs a sample by 1 / sampleRate (apps/feed-go DESIGN.md §19.6 T1).
  it('every sample carries sampleRate: the configured rate times the share its bounds admitted', async () => {
    let t = 0;
    const h = harness({
      config: { rate: 0.5, maxPerSecond: 10, maxInFlight: 1000 },
      now: () => t,
    });
    const burst = (n: number) => Array.from({ length: n }, () => serve(h)).filter(Boolean).length;
    // 40 selected in one instant: the bucket admits its 10 and drops 30. Each of the 10 is admitted
    // while the window holds fewer than 20 checks, so it carries the configured rate alone.
    expect(burst(40)).toBe(10);
    t = 1_000; // the bucket refills: 41 checks, 11 admitted
    expect(burst(1)).toBe(1);
    t = 70_000; // a new window: the previous one (41, 11) plus this one's; 25 checks, 10 admitted
    expect(burst(25)).toBe(10);
    t = 135_000; // a new window: the previous (25, 10) is still recent; 25 checks, 10 admitted
    expect(burst(25)).toBe(10);
    t = 300_000; // the last window ended over a minute ago: stale, so too few checks again
    expect(burst(1)).toBe(1);
    await h.flush();
    const rates = h.fetchMock.mock.calls.map(
      ([, init]) => (JSON.parse(init.body as string) as { sampleRate: number }).sampleRate
    );
    expect(rates).toHaveLength(32);
    expect(rates.slice(0, 10)).toEqual(Array(10).fill(0.5));
    expect(rates[10]).toBeCloseTo((0.5 * 11) / 41, 12);
    expect(rates[11]).toBeCloseTo((0.5 * 12) / 42, 12);
    expect(rates[21]).toBeCloseTo((0.5 * 11) / 26, 12);
    // Counted with the stale window (25 checks) it would be 0.5 * 11 / 26.
    expect(rates[31]).toBe(0.5);
  });

  it('a budget below one per second still admits one sample', () => {
    const h = harness({ config: { maxPerSecond: 0.1 }, now: () => 0 });
    expect(serve(h)).toBeDefined();
    expect(serve(h)).toBeUndefined();
  });

  it('counts the encode cost it paid, and drops the captured page once encoded', async () => {
    let t = 0;
    const h = harness({ now: () => (t += 5) });
    const sample = serve(h)!;
    expect(sample.captured).toBeDefined();
    await h.flush();
    const body = h.fetchMock.mock.calls[0][1].body as string;
    expect(h.encodes).toEqual([{ seconds: 0.005, bytes: Buffer.byteLength(body) }]);
    expect(sample.captured).toBeUndefined();
  });

  it('skips a non-200 answer and frees the slot', async () => {
    const h = harness();
    serve(h, request(), { status: 500 });
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual(['skipped_status']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('skips when nothing was captured (capture outside the sample scope)', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    h.shadow.capture({ items: [] }, superjson.serialize({ items: [] }), false); // no run() scope
    h.shadow.finish(sample, 200);
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual(['skipped_no_capture']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('pairs each of two interleaved samples with its own input and its own response', async () => {
    const h = harness();
    const procedure = 'model.getAssociatedResourcesCardData';
    const a = h.shadow.begin(request({ query: { trpc: procedure, input: 'input-A' } }))!;
    const b = h.shadow.begin(request({ query: { trpc: procedure, input: 'input-B' } }))!;
    const tick = () => new Promise<void>((r) => setImmediate(r));
    // Both handlers are in flight at once; B began last but serializes FIRST, A serializes after.
    const handlerA = h.shadow.run(a, async () => {
      await tick();
      await tick();
      h.shadow.capture({ page: 'A' }, superjson.serialize({ page: 'A' }), false);
    });
    const handlerB = h.shadow.run(b, async () => {
      await tick();
      h.shadow.capture({ page: 'B' }, superjson.serialize({ page: 'B' }), false);
    });
    await Promise.all([handlerA, handlerB]);
    h.shadow.finish(b, 200);
    h.shadow.finish(a, 200);
    await h.flush();

    const pairs = h.fetchMock.mock.calls
      .map(([, init]) => JSON.parse(init.body as string) as { input: string; node: unknown })
      .map(({ input, node }) => [input, node]);
    expect(pairs).toHaveLength(2);
    expect(pairs).toEqual(
      expect.arrayContaining([
        ['input-A', { json: { page: 'A' } }],
        ['input-B', { json: { page: 'B' } }],
      ])
    );
    expect(h.outcomes).toEqual(['sent', 'sent']);
  });

  it('keeps the first capture of a request (one unbatched call serializes one result)', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    h.shadow.run(sample, () => {
      h.shadow.capture({ a: 1 }, superjson.serialize({ a: 1 }), false);
      h.shadow.capture({ a: 2 }, superjson.serialize({ a: 2 }), false);
    });
    h.shadow.finish(sample, 200);
    await h.flush();
    expect(JSON.parse(h.fetchMock.mock.calls[0][1].body as string).node).toEqual({
      json: { a: 1 },
    });
  });

  it('a devalue response is captured by reference and superjson-encoded only at send time', async () => {
    const h = harness();
    const data = { items: [{ at: new Date('2026-02-03T04:05:06.000Z') }] };
    const serialize = vi.spyOn(superjson, 'serialize');
    try {
      serve(h, request(), { data, written: 'DEVALUE-STRING', devalue: true });
      expect(serialize).not.toHaveBeenCalled();
      await h.flush();
      expect(serialize).toHaveBeenCalledTimes(1);
    } finally {
      serialize.mockRestore();
    }
    const node = JSON.parse(h.fetchMock.mock.calls[0][1].body as string).node;
    expect(node).toEqual(JSON.parse(JSON.stringify(superjson.serialize(data))));
    expect(JSON.stringify(node)).not.toContain('DEVALUE-STRING');
  });

  it('counts a non-2xx answer as rejected', async () => {
    const h = harness({ fetchImpl: async () => new Response('no', { status: 503 }) });
    serve(h);
    await h.flush();
    expect(h.outcomes).toEqual(['rejected']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('counts a timeout and a connection error, and never throws', async () => {
    const timeout = harness({
      fetchImpl: async () => {
        throw new DOMException('timed out', 'TimeoutError');
      },
    });
    serve(timeout);
    await timeout.flush();
    expect(timeout.outcomes).toEqual(['timeout']);

    const refused = harness({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      },
    });
    serve(refused);
    await refused.flush();
    expect(refused.outcomes).toEqual(['error']);
    expect(refused.shadow.inFlight()).toBe(0);
  });

  it('a fetch that throws synchronously is counted, not thrown', async () => {
    const h = harness({
      fetchImpl: (() => {
        throw new TypeError('bad url');
      }) as never,
    });
    serve(h);
    await expect(h.flush()).resolves.toBeUndefined();
    expect(h.outcomes).toEqual(['error']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('a payload that cannot be encoded is counted, not thrown', async () => {
    const h = harness();
    serve(h, request(), { written: { json: { n: BigInt(1) } } as never });
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual(['skipped_encode']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('capture is a no-op with no sample in flight', () => {
    const h = harness();
    expect(() => h.shadow.capture({}, {}, false)).not.toThrow();
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('finish twice frees the slot once', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    h.shadow.finish(sample, 500);
    h.shadow.finish(sample, 500);
    expect(h.shadow.inFlight()).toBe(0);
    expect(h.outcomes).toEqual(['skipped_status']);
  });
});

// No REST route is sampled any more. `GET /api/v1/images` and both `GET /api/v1/models` routes (the
// list and `[id]`) were the REST samples, and the Node implementation of each is deleted (their routes
// forward to feed-go), so the sampler has no REST entry at all: no compare URL, no flag, no text-search
// switch, no Training Data header, no credential description and no metric label for any of them.
describe('createFeedGoShadow — no REST route (GET /api/v1/models, [id], /api/v1/images) is sampled', () => {
  it('no model route has a compare URL, whatever the env; the two old switches are inert', () => {
    const base = 'http://feed-go.internal.test:9090';
    const c = readFeedGoShadowConfig({
      FEED_GO_SHADOW_URL: base,
      FEED_GO_SHADOW_V1_MODELS_CREDENTIALS: 'true',
      FEED_GO_SHADOW_V1_MODELS_QUERY: 'true',
    });
    expect(c).toEqual(readFeedGoShadowConfig({ FEED_GO_SHADOW_URL: base }));
    // Control: the tRPC compare URLs are built from the same base.
    expect(c.infiniteUrl).toBe(`${base}/internal/shadow/image.getInfinite`);
    expect(Object.values(c)).not.toContain(`${base}/internal/shadow/api/v1/models`);
    expect(Object.values(c)).not.toContain(`${base}/internal/shadow/api/v1/models/id`);
    expect(Object.values(c)).not.toContain(`${base}/internal/shadow/api/v1/images`);
  });

  it('the sampler has no REST entry or REST capture', () => {
    const h = harness();
    expect(h.shadow).not.toHaveProperty('beginRest');
    expect(h.shadow).not.toHaveProperty('captureRest');
    // Control: the tRPC entry points are there.
    expect(typeof h.shadow.begin).toBe('function');
    expect(typeof h.shadow.capture).toBe('function');
  });

  it('a model-list request reaching the tRPC entry is not sampled; the default route is (control)', async () => {
    const h = harness();
    const list = {
      method: 'GET',
      url: '/api/v1/models?limit=1',
      headers: { host: 'civitai.com', cookie: '__Secure-civ-token=t' },
      query: { limit: '1' },
    };
    expect(h.shadow.begin(list)).toBeUndefined();
    expect(h.shadow.begin(request())?.endpoint).toBe('model-associated');
  });

  it('has no model or images metric label', () => {
    expect([...FEED_GO_SHADOW_ENDPOINTS]).not.toContain('v1-models');
    expect([...FEED_GO_SHADOW_ENDPOINTS]).not.toContain('v1-models-id');
    expect([...FEED_GO_SHADOW_ENDPOINTS]).not.toContain('v1-images');
    expect([...FEED_GO_SHADOW_ENDPOINTS]).toContain('infinite');
  });
});

describe('createFeedGoShadow — image.getInfinite', () => {
  const infiniteRequest = (overrides: Record<string, unknown> = {}) =>
    request({ query: { trpc: 'image.getInfinite', input: INPUT }, ...overrides });

  it('POSTs the raw input, the forwarded headers and the written envelope to its own path', async () => {
    const h = harness({ associated: false, infinite: true });
    const data = {
      items: [{ id: 8001, createdAt: new Date('2026-01-02T00:00:00.000Z') }],
      source: 'feed',
    };
    const written = superjson.serialize(data);
    const sample = serve(
      h,
      infiniteRequest({ headers: { host: 'civitai.com', cookie: 'a=b; __Secure-civ-token=t' } }),
      { data, written }
    );
    expect(sample?.endpoint).toBe('infinite');
    await h.flush();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(INF_URL);
    expect(JSON.parse(init.body as string)).toEqual({
      input: INPUT,
      headers: { host: 'civitai.com', cookie: '__Secure-civ-token=t' },
      node: JSON.parse(JSON.stringify(written)),
      sampleRate: 1,
    });
    expect(h.outcomes).toEqual(['sent']);
    expect(h.endpoints).toEqual(['infinite']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('has its own flag: the default-route flag does not sample it, nor its flag the default route', () => {
    const gallery = harness({ associated: true, infinite: false });
    expect(gallery.shadow.begin(infiniteRequest())).toBeUndefined();
    expect(gallery.shadow.begin(request())?.endpoint).toBe('model-associated');
    const infinite = harness({ associated: false, infinite: true });
    expect(infinite.shadow.begin(request())).toBeUndefined();
    expect(infinite.shadow.begin(infiniteRequest())?.endpoint).toBe('infinite');
  });

  it('shares the in-flight cap with the default procedure', async () => {
    const h = harness({ infinite: true, config: { maxInFlight: 1 } });
    expect(h.shadow.begin(request())).toBeDefined();
    expect(h.shadow.begin(infiniteRequest())).toBeUndefined();
    expect(h.outcomes).toEqual(['dropped_overload']);
    expect(h.endpoints).toEqual(['infinite']);
  });

  it('has its own per-second bucket, so it cannot starve the default route', async () => {
    const h = harness({ infinite: true, config: { maxPerSecond: 1 }, now: () => 0 });
    serve(h, infiniteRequest());
    await h.flush();
    serve(h, infiniteRequest());
    await h.flush();
    expect(h.outcomes).toEqual(['sent', 'dropped_rate_limit']);
    expect(h.endpoints).toEqual(['infinite', 'infinite']);
    // The default procedure's bucket is untouched.
    expect(h.shadow.begin(request())?.endpoint).toBe('model-associated');
  });

  it('a non-200 answer is skipped and frees the slot', async () => {
    const h = harness({ infinite: true });
    serve(h, infiniteRequest(), { status: 400 });
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual(['skipped_status']);
    expect(h.endpoints).toEqual(['infinite']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  // feed-go DESIGN.md §19.6 T4: a credentialed image.getInfinite request is sent corpus-only in place
  // of its shadow sample, the credential taken out.
  describe('corpus-only samples, with FEED_GO_SHADOW_CORPUS_ONLY_RATE', () => {
    // A distinctive synthetic key: it must appear nowhere in what is sent.
    const KEY = 'zq7-synthetic-K3y-Inf41'; // gitleaks:allow synthetic test key
    const keptHeaders = { host: 'civitai.com', 'cf-ipcountry': 'GB', 'x-isuk': 'true' };
    const keyedHeaders = (extra: Record<string, string> = {}) => ({
      ...keptHeaders,
      cookie: '__Secure-civ-token=session-value; theme=dark',
      ...extra,
    });
    const bearer = { authorization: `Bearer ${KEY}` };

    /** Every string the fetch mock was called with: the URL, the headers and the body. */
    function sentText(h: ReturnType<typeof harness>) {
      return h.fetchMock.mock.calls
        .map(([url, init]) =>
          [url, JSON.stringify(init.headers ?? {}), String(init.body)].join('\n')
        )
        .join('\n');
    }

    it.each([
      [
        'an Authorization bearer header',
        infiniteRequest({ headers: keyedHeaders(bearer) }),
        'header',
      ],
      [
        'a ?token= key',
        infiniteRequest({
          headers: keyedHeaders(),
          query: { trpc: 'image.getInfinite', input: INPUT, token: KEY },
        }),
        'query',
      ],
      [
        'a bearer header and the key under another credential-named query pair',
        infiniteRequest({
          headers: keyedHeaders(bearer),
          query: { trpc: 'image.getInfinite', input: INPUT, apiKey: KEY },
        }),
        'header',
      ],
    ] as const)(
      '%s: posted in place of the shadow sample, the credential taken out, no Node answer',
      async (_name, req, credential) => {
        const h = harness({ infinite: true, config: { corpusOnlyRate: 0.5 } });
        // The handler gets no sample: Node's answer is never captured or waited for.
        expect(h.shadow.begin(req)).toBeUndefined();
        expect(h.fetchMock).not.toHaveBeenCalled();
        await h.flush();
        expect(h.fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = h.fetchMock.mock.calls[0];
        expect(url).toBe(INF_URL);
        expect(JSON.parse(init.body as string)).toEqual({
          corpusOnly: true,
          credential,
          sampleRate: 0.5,
          input: INPUT,
          headers: keptHeaders,
        });
        const sent = sentText(h);
        expect(sent).not.toContain(KEY);
        expect(sent).not.toContain('session-value');
        expect(sent).not.toContain('authorization');
        expect(sent).not.toContain('"node"');
        expect(h.outcomes).toEqual(['corpus_only']);
        expect(h.endpoints).toEqual(['infinite']);
        expect(h.shadow.inFlight()).toBe(0);
      }
    );

    /** A credentialed request served as an ordinary shadow sample: what it posted. */
    async function ordinarySample(h: ReturnType<typeof harness>, req: ReturnType<typeof request>) {
      const sample = serve(h, req);
      expect(sample?.endpoint).toBe(
        req.query.trpc === 'image.getInfinite' ? 'infinite' : 'model-associated'
      );
      await h.flush();
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
      expect(h.outcomes).toEqual(['sent']);
      return JSON.parse(h.fetchMock.mock.calls[0][1].body as string) as Record<string, unknown>;
    }

    it.each([
      ['off (the default)', {}],
      ['rate 0', { corpusOnlyRate: 0 }],
    ] as const)('%s: still an ordinary shadow sample', async (_name, cfg) => {
      const h = harness({ infinite: true, config: cfg });
      const body = await ordinarySample(h, infiniteRequest({ headers: keyedHeaders(bearer) }));
      expect(body).not.toHaveProperty('corpusOnly');
      expect(body.headers).toEqual({
        ...keptHeaders,
        cookie: '__Secure-civ-token=session-value',
        authorization: 'present',
      });
    });

    it('not picked at its rate: an ordinary shadow sample', async () => {
      // random 0.5: under the base rate 1, not under the corpus-only rate 0.5.
      const h = harness({ infinite: true, config: { corpusOnlyRate: 0.5 }, random: 0.5 });
      const body = await ordinarySample(h, infiniteRequest({ headers: keyedHeaders(bearer) }));
      expect(body).not.toHaveProperty('corpusOnly');
    });

    it.each([
      [
        'a bearer header and a ?token= at once',
        infiniteRequest({
          headers: keyedHeaders(bearer),
          query: { trpc: 'image.getInfinite', input: INPUT, token: KEY },
        }),
      ],
      [
        'an input that holds the key',
        infiniteRequest({
          headers: keyedHeaders(bearer),
          query: { trpc: 'image.getInfinite', input: `{"json":{"limit":5,"note":"${KEY}"}}` },
        }),
      ],
      [
        'an input that holds the key behind a JSON escape',
        infiniteRequest({
          headers: keyedHeaders(bearer),
          query: {
            trpc: 'image.getInfinite',
            input: `{"json":{"limit":5,"note":"\\u007a${KEY.slice(1)}"}}`,
          },
        }),
      ],
      [
        'a kept header that holds the key',
        infiniteRequest({ headers: { ...keyedHeaders(bearer), host: `${KEY}.example` } }),
      ],
      ['model.getAssociatedResourcesCardData', request({ headers: keyedHeaders(bearer) })],
    ] as const)('%s: not sent corpus-only, an ordinary shadow sample', async (_name, req) => {
      const h = harness({ infinite: true, config: { corpusOnlyRate: 1 } });
      const body = await ordinarySample(h, req);
      expect(body).not.toHaveProperty('corpusOnly');
      expect((body.headers as Record<string, string>).authorization).toBe('present');
    });

    it('a request with no credential is an ordinary shadow sample, whatever the rate', async () => {
      const h = harness({ infinite: true, config: { corpusOnlyRate: 1 } });
      const body = await ordinarySample(h, infiniteRequest({ headers: keptHeaders }));
      expect(body).not.toHaveProperty('corpusOnly');
      expect(body.headers).toEqual(keptHeaders);
    });

    it('takes the shared in-flight cap and the infinite bucket like a sample', async () => {
      const full = harness({ infinite: true, config: { corpusOnlyRate: 1, maxInFlight: 1 } });
      // A default-route sample holds the only slot.
      expect(full.shadow.begin(request())).toBeDefined();
      expect(full.shadow.begin(infiniteRequest({ headers: keyedHeaders(bearer) }))).toBeUndefined();
      await full.flush();
      expect(full.fetchMock).not.toHaveBeenCalled();
      expect(full.outcomes).toEqual(['dropped_overload']);
      expect(full.endpoints).toEqual(['infinite']);

      const h = harness({
        infinite: true,
        config: { corpusOnlyRate: 1, maxPerSecond: 1 },
        now: () => 0,
      });
      expect(h.shadow.begin(infiniteRequest({ headers: keyedHeaders(bearer) }))).toBeUndefined();
      await h.flush();
      expect(h.shadow.begin(infiniteRequest({ headers: keyedHeaders(bearer) }))).toBeUndefined();
      await h.flush();
      expect(h.outcomes).toEqual(['corpus_only', 'dropped_rate_limit']);
      expect(h.fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

// model.getAll's Node implementation is deleted (the procedure forwards to the Go feed service): no
// Node answer to compare, so it is never mirrored, and never probed.
describe('createFeedGoShadow — model.getAll', () => {
  it('is never sampled or probed, with every flag on and every rate at 1', async () => {
    const h = harness({
      infinite: true,
      associated: true,
      config: { probeRate: 1, probeInfiniteUrl: 'http://feed-go.test:9090/internal/probe/x' },
    });
    expect(serve(h, request({ query: { trpc: 'model.getAll', input: INPUT } }))).toBeUndefined();
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([]);
    // Control: the same sampler mirrors image.getInfinite.
    expect(
      serve(h, request({ query: { trpc: 'image.getInfinite', input: INPUT } }))?.endpoint
    ).toBe('infinite');
  });
});

describe('createFeedGoShadow — response headers against feed-go', () => {
  // What a response holds after the handler: the wrapper's and handler's headers, Next's ETag and
  // Content-Type, the router's config headers, the proxy's X-Handled-By.
  const fullResponse = () => ({
    getHeaders: () => ({
      'x-frame-options': 'DENY',
      'x-handled-by': 'pod-a',
      vary: 'Authorization',
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'Authorization, Content-Type, *',
      'access-control-allow-methods': 'GET',
      'cache-control': 'public, s-maxage=300, stale-while-revalidate=150',
      etag: '"abc123"',
      'content-type': 'application/json; charset=utf-8',
      'content-length': 42,
    }),
  });

  it('the list is the one feed-go compares (shadow.ComparedHeaders)', () => {
    // Read from the Go source, so a header added on either side without the other fails here: one
    // Node forwards that Go never compares is dead weight, one Go compares that Node never sends
    // reads as missing-in-node on every sample. (feed-go's RESTComparedHeaders, the REST samples'
    // longer list, has no Node sender since the last REST sample went with the model list.)
    const src = readFileSync(
      join(process.cwd(), 'apps/feed-go/internal/shadow/response.go'),
      'utf8'
    );
    const names = (text: string | undefined) =>
      [...(text ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const base = names(/var ComparedHeaders = \[\]string\{([^}]*)\}/.exec(src)?.[1]);
    expect(base.length).toBeGreaterThan(0);
    expect([...FEED_GO_COMPARED_RESPONSE_HEADERS]).toEqual(base);
  });

  it('a tRPC sample keeps the base list and no set marker', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    const data = { items: [] };
    h.shadow.run(sample, () => h.shadow.capture(data, superjson.serialize(data), false));
    h.shadow.finish(sample, 200, fullResponse());
    await h.flush();
    const body = JSON.parse(h.fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('responseHeaderSet');
    expect(body.responseHeaders).toEqual({
      vary: 'Authorization',
      'cache-control': 'public, s-maxage=300, stale-while-revalidate=150',
    });
  });

  it('a tRPC sample is read when finish is called, even on a response not yet sent', async () => {
    const h = harness();
    const sample = h.shadow.begin(request())!;
    const data = { items: [] };
    h.shadow.run(sample, () => h.shadow.capture(data, superjson.serialize(data), false));
    const res = {
      statusCode: 200,
      headersSent: false,
      getHeaders: () => ({ 'cache-control': 'private, no-store' }),
    };
    h.shadow.finish(sample, 200, res);
    expect(h.queued).toHaveLength(1);
    await h.flush();
    const body = JSON.parse(h.fetchMock.mock.calls[0][1].body as string);
    expect(body.responseHeaders).toEqual({ 'cache-control': 'private, no-store' });
  });
});

// Site search's Node implementation is deleted (the route forwards to the Go feed service), so the
// sampler has no site-search route: no compare URL, no flag, no `beginSiteSearch`, no metric label.
describe('createFeedGoShadow — POST /api/search/* is never sampled', () => {
  it('has no site-search route, URL or label', () => {
    const h = harness();
    expect(h.shadow).not.toHaveProperty('beginSiteSearch');
    expect(h.shadow).not.toHaveProperty('captureSiteSearch');
    expect(
      readFeedGoShadowConfig({ FEED_GO_SHADOW_URL: 'http://feed-go.test:9090' })
    ).not.toHaveProperty('siteSearchUrl');
    expect([...FEED_GO_SHADOW_ENDPOINTS]).toEqual(['infinite', 'model-associated']);
  });
});

describe('sampleSsrPrefetch (a page prefetch posted as an infinite sample)', () => {
  const ssrReq = {
    headers: {
      host: 'civitai.com',
      cookie: 'a=1; __Secure-civ-token=tok',
      'x-civitai-verified-bot': 'bingbot',
    },
    query: {},
  };
  const value = { items: [{ id: 3, at: new Date(Date.UTC(2026, 0, 2)), gone: undefined }] };
  const infReq = request({ query: { trpc: 'image.getInfinite', input: INPUT } });

  it('posts {input, headers, node, source: ssr} to the infinite compare path, Node value as superjson', async () => {
    // The rate draw is the caller's: a random of 0.99 against FEED_GO_SHADOW_SAMPLE_RATE 0 still posts.
    const h = harness({ config: { rate: 0 }, random: 0.99, infinite: true });
    expect(h.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 0.25)).toBe(true);
    expect(h.fetchMock).not.toHaveBeenCalled(); // encoded off the request path
    await h.flush();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = h.fetchMock.mock.calls[0];
    expect(url).toBe(INF_URL);
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      input: INPUT,
      headers: {
        host: 'civitai.com',
        cookie: '__Secure-civ-token=tok',
        'x-civitai-verified-bot': 'bingbot',
      },
      node: JSON.parse(JSON.stringify(superjson.serialize(value))),
      sampleRate: 0.25,
      source: 'ssr',
    });
    expect(h.outcomes).toEqual(['sent']);
    expect(h.endpoints).toEqual(['infinite']);
    expect(h.shadow.inFlight()).toBe(0);
  });

  it('honours the feed-go-shadow-infinite kill flag', async () => {
    const h = harness({ infinite: false });
    expect(h.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(false);
    await h.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(h.outcomes).toEqual([]);
  });

  it('an /api/trpc infinite sample carries no source', async () => {
    const h = harness({ infinite: true });
    serve(h, infReq);
    await h.flush();
    expect(h.fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(h.fetchMock.mock.calls[0][1].body))).not.toHaveProperty('source');
  });

  it('has a per-second bucket of its own: neither source drains the other', async () => {
    const h = harness({ infinite: true, config: { maxPerSecond: 1 } });
    // The /api/trpc sampler spends its one token for this second...
    expect(h.shadow.begin(infReq)).toBeDefined();
    expect(h.shadow.begin(infReq)).toBeUndefined();
    expect(h.outcomes).toEqual(['dropped_rate_limit']);
    // ...and a page-prefetch sample still has its own, once.
    expect(h.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(true);
    expect(h.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(false);
    expect(h.outcomes).toEqual(['dropped_rate_limit', 'dropped_rate_limit']);
  });

  it('is bounded by the in-flight cap, and never posts a credentialed request or without a URL', async () => {
    const full = harness({ infinite: true, config: { maxInFlight: 1 } });
    expect(full.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(true);
    expect(full.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(false);
    expect(full.outcomes).toEqual(['dropped_overload']);

    const h = harness({ infinite: true });
    const bearer = { ...ssrReq, headers: { ...ssrReq.headers, authorization: 'Bearer k' } };
    expect(h.shadow.sampleSsrPrefetch(bearer, INPUT, value, 1)).toBe(false);
    expect(h.shadow.sampleSsrPrefetch({ ...ssrReq, query: { token: 'k' } }, INPUT, value, 1)).toBe(
      false
    );
    expect(h.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 0)).toBe(false);
    const noUrl = harness({ infinite: true, config: { infiniteUrl: undefined } });
    expect(noUrl.shadow.sampleSsrPrefetch(ssrReq, INPUT, value, 1)).toBe(false);
    await h.flush();
    await noUrl.flush();
    expect(h.fetchMock).not.toHaveBeenCalled();
    expect(noUrl.fetchMock).not.toHaveBeenCalled();
  });
});
