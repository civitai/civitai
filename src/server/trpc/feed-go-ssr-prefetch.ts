import superjson from 'superjson';
import { FLIPT_FEATURE_FLAGS, isFliptSync } from '~/server/flipt/client';
import type * as SsrPrefetchMetrics from '~/server/prom/feed-go-ssr-prefetch.metrics';
import type { ForwardedRequestLike } from '~/server/trpc/feed-go-forwarded-headers';
import { hasApiCredential, pickShadowHeaders } from '~/server/trpc/feed-go-forwarded-headers';
import { envNumber } from '~/server/utils/shadow-sampler';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { BOT_CACHE_REQ_KEY } from '~/shared/constants/bot-cache.constants';
import { ssrRolloutEntityId } from '~/server/utils/ssr-rollout-entity';
import { withSsrPrefetchSpan } from '~/server/utils/ssr-prefetch-spans';
import type { Session } from '~/types/session';

/**
 * SSR prefetch via feed-go (apps/feed-go DESIGN.md §14.12): a page's getServerSideProps asks
 * feed-go's internal SSR serve endpoint for its `image.getInfinite` prefetch instead of running the
 * procedure in-process, and seeds the SAME dehydrated state with the answer. Nothing changes for the
 * page, the client or SEO: the query key, the cached shape (`{ pages: [result], pageParams: [null] }`)
 * and the dehydrate step are the ones `ssg.image.getInfinite.prefetchInfinite` uses, because the
 * query is built from tRPC's own `infiniteQueryOptions` for the same input and fetched by the same
 * `queryClient.prefetchInfiniteQuery`; only its `queryFn` asks feed-go first.
 *
 * - **Serving** (the default-off Flipt flag `feed-go-ssr-prefetch-infinite` on for the request's
 *   entity: the user id, or one of the anonymous buckets; the only serving gate): the `queryFn` POSTs
 *   the input and the forwarded headers (`feed-go-forwarded-headers.ts`: the session cookies only,
 *   host, region, the verified-crawler header the bot-detection middleware decided) and, on a served
 *   answer, returns its superjson envelope decoded. At most `FEED_GO_SSR_PREFETCH_MAX_IN_FLIGHT`
 *   (default 16) calls per process are open at once; past that the prefetch runs Node's resolver
 *   without asking (`overload`). A bot-cache candidate (`_app` marked it with BOT_CACHE_REQ_KEY: its
 *   render may be stored and served to others) is never served from feed-go
 *   (`skipped_bot_cache`); it can still be a parity sample. On anything else (a hand-back, a 404 from a
 *   feed-go without the endpoint, any other status, a timeout, a failure, an answer that does not
 *   decode) it runs tRPC's own `queryFn`, Node's resolver exactly as today: a failure costs one round
 *   trip, never a missing prefetch.
 * - **Parity** (`FEED_GO_SSR_PREFETCH_PARITY_RATE`, default 0, whatever the flag says): Node's resolver
 *   seeds the state, and its value is posted to feed-go as an `image.getInfinite` shadow sample
 *   marked `source: 'ssr'` by the existing sampler (`sampleFeedGoShadowSsrPrefetch` in
 *   `feed-go-shadow.ts`: its `feed-go-shadow-infinite` kill flag, its in-flight cap, a per-second
 *   bucket of its own). feed-go compares it as any sample but counts it in its own
 *   feed_go_ssr_shadow_* families (per viewer class, the crawler class included); nothing is
 *   compared here.
 * - **Off** (`FEED_GO_SHADOW_URL` unset): the page's call is
 *   `ssg.image.getInfinite.prefetchInfinite(input)` unchanged.
 *
 * A request carrying an API credential is never sent (feed-go would only hand it back:
 * `skipped_credential`). Counted on `civitai_app_feed_go_ssr_prefetch_total` and
 * `civitai_app_feed_go_ssr_prefetch_call_seconds`, by the page request's kind (`request`) and
 * verified-crawler class (`bot_class`); the metrics module is loaded lazily, as is the shadow sampler
 * (this file is imported by pages). A served prefetch is not a Node resolver call, so it is absent
 * from `civitai_app_ssr_prefetch_calls_total`.
 *
 * A plain query's prefetch (`prefetchQuery`: `user.getCreator`, DESIGN.md §26.5,
 * `hiddenPreferences.getHidden`, §27, and `image.getGenerationData`, §36.6) takes the same
 * serving path to `/internal/serve/<procedure>`, each procedure behind a default-off Flipt flag of its
 * own (SSR_QUERY_PROCEDURES), with no parity sample and no bot-cache skip. A bot-cache candidate is
 * signed out, and feed-go answers it exactly what Node's resolver would put into that render: the same
 * answer for every non-moderator (`user.getCreator`), or the signed-out viewer's
 * (`hiddenPreferences.getHidden`, which also sends the page's viewer so feed-go hands back when it reads
 * the session differently: `assertViewer`). `image.getGenerationData` is asked only for a signed-in page
 * whose session is not a moderator's (`skipped_viewer` otherwise), with its viewer sent the same way.
 *
 * 🔴 The forwarded session cookie is a bearer credential: `FEED_GO_SHADOW_URL` must be feed-go's
 * in-cluster internal listener, never a public hostname.
 */

type FeedGoSsrCallOutcome = SsrPrefetchMetrics.FeedGoSsrCallOutcome;
type FeedGoSsrPrefetchProcedure = SsrPrefetchMetrics.FeedGoSsrPrefetchProcedure;
type FeedGoSsrPrefetchOutcome = SsrPrefetchMetrics.FeedGoSsrPrefetchOutcome;

export const FEED_GO_SSR_SERVE_PATH_PREFIX = '/internal/serve/';
export const FEED_GO_SSR_SERVE_INFINITE_PATH = `${FEED_GO_SSR_SERVE_PATH_PREFIX}image.getInfinite`;

/**
 * The plain-query procedures a page may prefetch through feed-go (`prefetchQuery`), each with the
 * default-off Flipt flag that serves it (per request entity, as `feed-go-ssr-prefetch-infinite`).
 */
export const SSR_QUERY_PROCEDURES = {
  'user.getCreator': FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_USER_CREATOR,
  'hiddenPreferences.getHidden': FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_HIDDEN_PREFS,
  'image.getGenerationData': FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_GENERATION_DATA,
} as const;
export type SsrQueryProcedure = keyof typeof SSR_QUERY_PROCEDURES;

/** feed-go's SSR serve URL for `procedure`, beside the image.getInfinite endpoint `infiniteUrl`. */
export function ssrServeUrl(infiniteUrl: string, procedure: string): string {
  return new URL(FEED_GO_SSR_SERVE_PATH_PREFIX + procedure, infiniteUrl).toString();
}
/** feed-go's answer header naming who answered (`go`: served; `node`: handed back). */
export const FEED_GO_SERVED_BY_HEADER = 'x-feed-go-served';
/**
 * The page's own viewer, sent beside the forwarded headers on a procedure whose answer is the viewer's
 * (`assertViewer`): the session's user id, or `anon`. Never read from the page request.
 */
export const FEED_GO_SSR_VIEWER_HEADER = 'x-feed-go-ssr-viewer';
/**
 * The wire shape a `hiddenPreferences.getHidden` answer takes, from the request's own
 * `hiddenPrefsCompact` feature: `compact` (toCompactHiddenPreferences) or `legacy`. Written by the page,
 * never read from the page request.
 */
export const FEED_GO_SSR_HIDDEN_PREFS_SHAPE_HEADER = 'x-feed-go-ssr-hidden-prefs-shape';
/** feed-go's hand-back reason header. */
export const FEED_GO_HANDBACK_REASON_HEADER = 'x-feed-go-handback-reason';

/**
 * About twice feed-go's served image.getInfinite p95 (~0.19 s): a hand-back past it costs the page
 * the wait plus Node's own resolver, so the bound is kept tight.
 */
export const SSR_PREFETCH_DEFAULT_TIMEOUT_MS = 400;
export const SSR_PREFETCH_MAX_TIMEOUT_MS = 10_000;
export const SSR_PREFETCH_DEFAULT_MAX_IN_FLIGHT = 16;

export type FeedGoSsrPrefetchConfig = {
  /** The SSR serve endpoint's URL, or undefined (off). */
  url: string | undefined;
  timeoutMs: number;
  /** The fraction of prefetches posted as shadow samples (0 = none). */
  parityRate: number;
  /** Serve calls open at once per process; past it, Node's resolver (`overload`). */
  maxInFlight: number;
};

type Env = Record<string, string | undefined>;

/**
 * Parse the env. `FEED_GO_SHADOW_URL` is the BASE of feed-go's internal listener (the shadow
 * sampler's); the endpoint path is appended. A value that is not an http(s) URL turns this off.
 */
export function readFeedGoSsrPrefetchConfig(env: Env = process.env): FeedGoSsrPrefetchConfig {
  let url: string | undefined;
  const base = env.FEED_GO_SHADOW_URL?.trim();
  if (base) {
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        url = new URL(FEED_GO_SSR_SERVE_INFINITE_PATH, parsed).toString();
      }
    } catch {
      url = undefined;
    }
  }
  return {
    url,
    timeoutMs: Math.round(
      envNumber(
        env.FEED_GO_SSR_PREFETCH_TIMEOUT_MS,
        SSR_PREFETCH_DEFAULT_TIMEOUT_MS,
        1,
        SSR_PREFETCH_MAX_TIMEOUT_MS
      )
    ),
    parityRate: envNumber(env.FEED_GO_SSR_PREFETCH_PARITY_RATE, 0, 0, 1),
    maxInFlight: Math.floor(
      envNumber(env.FEED_GO_SSR_PREFETCH_MAX_IN_FLIGHT, SSR_PREFETCH_DEFAULT_MAX_IN_FLIGHT, 1, 1024)
    ),
  };
}

/** One call's answer. `value` is the decoded result of a served call. */
export type FeedGoSsrAnswer =
  | { outcome: 'served'; value: unknown }
  | { outcome: Exclude<FeedGoSsrCallOutcome, 'served'>; reason?: string };

/**
 * The parts of the page's server-side helpers this uses: `ssg.image.getInfinite`'s own
 * `prefetchInfinite` (off) and `infiniteQueryOptions` (the key and Node's `queryFn`), and the
 * helpers' query client, so the query lands where `dehydrateSsgState` reads it.
 */
export type SsrImageInfiniteHelpers = {
  queryClient: { prefetchInfiniteQuery(options: never): Promise<void> };
  image: {
    getInfinite: {
      prefetchInfinite(input: never): Promise<void>;
      infiniteQueryOptions(input: never): { queryKey: unknown; queryFn?: unknown };
    };
  };
};

/** The page request: its headers and target (the `?token=` check and the `request` label read it). */
export type SsrPrefetchRequest = {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  /** `_app`'s bot-cache mark (BOT_CACHE_REQ_KEY): a candidate is never served from feed-go. */
  [BOT_CACHE_REQ_KEY]?: string;
};

export type PrefetchImageInfiniteArgs<TInput> = {
  ssg: SsrImageInfiniteHelpers;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  input: TInput;
};

/**
 * A plain query's server-side helper (`ssg.user.getCreator`): its own `prefetch` (off) and
 * `queryOptions` (the key and Node's `queryFn`).
 */
export type SsrQueryHelper = {
  prefetch(input: never): Promise<void>;
  queryOptions(input: never): { queryKey: unknown; queryFn?: unknown };
};

export type PrefetchQueryArgs<TInput> = {
  procedure: SsrQueryProcedure;
  /**
   * Headers the page itself writes beside the forwarded ones (never taken from the page request): what
   * the request's own context decides and feed-go must answer by (the wire shape of getHidden).
   */
  pageHeaders?: Record<string, string>;
  /**
   * Send the page's viewer (FEED_GO_SSR_VIEWER_HEADER: the session's user id, or `anon`): for a
   * procedure whose answer is the viewer's own, feed-go hands back when it reads the session otherwise.
   */
  assertViewer?: boolean;
  /**
   * Whether feed-go serves this page's viewer at all (absent: it does). False, inside the rollout: Node's
   * resolver without asking (`skipped_viewer`), as feed-go would only hand it back.
   */
  viewerServed?: boolean;
  /**
   * Runs on a served answer, before it is seeded: what Node's path would have done to the page's
   * input in place (the procedure's middleware writes to the object the query key holds), so a served
   * answer leaves the same query key as Node's resolver. Never runs when Node's resolver does.
   */
  onServed?: () => void;
  /** The page's helpers' query client, where `dehydrateSsgState` reads the query. */
  queryClient: { prefetchQuery(options: never): Promise<void> };
  helper: SsrQueryHelper;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  input: TInput;
};

export type FeedGoSsrPrefetchDeps = {
  config: FeedGoSsrPrefetchConfig;
  /** The `feed-go-ssr-prefetch-infinite` flag for an entity. */
  enabled: (entityId: string) => boolean;
  /** A plain-query procedure's flag (SSR_QUERY_PROCEDURES) for an entity. Absent: off. */
  queryEnabled?: (procedure: SsrQueryProcedure, entityId: string) => boolean;
  /**
   * Posts a parity prefetch's shadow sample (production: `sampleFeedGoShadowSsrPrefetch`, loaded
   * lazily): the forwarded request, the raw tRPC input, Node's value, the rate it was drawn at.
   */
  shadow?: (req: ForwardedRequestLike, input: string, value: unknown, sampledAt: number) => void;
  fetch?: typeof fetch;
  random?: () => number;
  /** Milliseconds clock for the call duration (production: `performance.now`). */
  now?: () => number;
  /** `procedure` is the prefetched procedure (image.getInfinite when the call does not say). */
  record?: (
    outcome: FeedGoSsrPrefetchOutcome,
    req: SsrPrefetchRequest,
    reason?: string,
    procedure?: FeedGoSsrPrefetchProcedure
  ) => void;
  observeCall?: (
    outcome: FeedGoSsrCallOutcome,
    req: SsrPrefetchRequest,
    seconds: number,
    procedure?: FeedGoSsrPrefetchProcedure
  ) => void;
};

/** The page query string of a request target, as `req.query` would hold it. */
function queryOf(url: string | undefined): ForwardedRequestLike['query'] {
  const out: Record<string, string | string[]> = {};
  const q = url?.indexOf('?') ?? -1;
  if (!url || q < 0) return out;
  for (const [k, v] of new URLSearchParams(url.slice(q + 1))) {
    const prev = out[k];
    out[k] = prev === undefined ? v : Array.isArray(prev) ? [...prev, v] : [prev, v];
  }
  return out;
}

export function createFeedGoSsrPrefetch(deps: FeedGoSsrPrefetchDeps) {
  const { config, enabled } = deps;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const random = deps.random ?? Math.random;
  const now = deps.now ?? (() => performance.now());
  const shadow = deps.shadow ?? (() => undefined);
  const record = deps.record ?? (() => undefined);
  const observeCall = deps.observeCall ?? (() => undefined);
  const queryEnabled = deps.queryEnabled ?? (() => false);
  let inFlight = 0;

  /**
   * POST one prefetch to feed-go (`url`: the image.getInfinite endpoint unless given) and read its
   * answer. Never throws.
   */
  async function ask(
    body: string,
    req: SsrPrefetchRequest,
    url: string = config.url!,
    procedure?: FeedGoSsrPrefetchProcedure
  ): Promise<FeedGoSsrAnswer> {
    const started = now();
    const answer = await (async (): Promise<FeedGoSsrAnswer> => {
      try {
        const res = await doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          // The shared helper, which honours the outbound-fetch-timeouts-off switch (then feed-go's own
          // request budget bounds the call).
          signal: fetchTimeoutSignal(config.timeoutMs),
        });
        const servedBy = res.headers.get(FEED_GO_SERVED_BY_HEADER);
        if (res.status === 200 && servedBy === 'go') {
          const value = superjson.deserialize(JSON.parse(await res.text()));
          // A result is an object (the page); anything else is not an answer to seed.
          if (!value || typeof value !== 'object') return { outcome: 'error' };
          return { outcome: 'served', value };
        }
        res.body?.cancel().catch(() => undefined);
        if (servedBy === 'node') {
          return {
            outcome: 'fallback',
            reason: res.headers.get(FEED_GO_HANDBACK_REASON_HEADER) ?? undefined,
          };
        }
        return { outcome: res.status === 404 ? 'not_found' : 'rejected' };
      } catch (err) {
        const name = (err as { name?: string } | undefined)?.name;
        return { outcome: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error' };
      }
    })();
    if (procedure) observeCall(answer.outcome, req, (now() - started) / 1000, procedure);
    else observeCall(answer.outcome, req, (now() - started) / 1000);
    return answer;
  }

  /**
   * The page's `ssg.image.getInfinite.prefetchInfinite(input)`, asking feed-go first when the flag
   * says so, or posting a shadow sample of Node's answer at the parity rate (see the module doc).
   * Resolves when the query has settled, as `prefetchInfinite` does; never rejects for a feed-go
   * failure.
   */
  async function prefetchImageInfinite<TInput>({
    ssg,
    req,
    session,
    input,
  }: PrefetchImageInfiniteArgs<TInput>): Promise<void> {
    const getInfinite = ssg.image.getInfinite;
    const plain = () => getInfinite.prefetchInfinite(input as never);
    if (!config.url) return plain();

    let forwarded: ForwardedRequestLike;
    let options: { queryKey: unknown; queryFn?: unknown };
    let parity = false;
    try {
      forwarded = { headers: req.headers, query: queryOf(req.url) };
      if (hasApiCredential(forwarded)) {
        record('skipped_credential', req);
        return plain();
      }
      parity = config.parityRate > 0 && random() < config.parityRate;
      if (!parity && !enabled(ssrRolloutEntityId(session, random))) {
        record('flag_off', req);
        return plain();
      }
      // A render the bot cache may store and serve to others stays on Node's resolver until the
      // crawler class's SSR parity is clean (the ramp's gate); parity may still sample it.
      if (!parity && req[BOT_CACHE_REQ_KEY]) {
        record('skipped_bot_cache', req);
        return plain();
      }
      options = getInfinite.infiniteQueryOptions(input as never);
    } catch {
      return plain();
    }
    const nodeQueryFn = options.queryFn;
    if (typeof nodeQueryFn !== 'function') return plain();
    const node = (context: unknown) => (nodeQueryFn as (context: unknown) => unknown)(context);

    let rawInput: string;
    try {
      // The raw tRPC `input` as the web client sends it (feed-go's trpc.ParseInput reads this).
      rawInput = JSON.stringify(superjson.serialize(input));
    } catch {
      return plain();
    }

    const served = async (context: unknown) => {
      if (inFlight >= config.maxInFlight) {
        record('overload', req);
        return node(context);
      }
      inFlight++;
      let answer: FeedGoSsrAnswer;
      try {
        answer = await ask(
          JSON.stringify({ input: rawInput, headers: pickShadowHeaders(forwarded) }),
          req
        );
      } finally {
        inFlight--;
      }
      record(answer.outcome, req, 'reason' in answer ? answer.reason : undefined);
      if (answer.outcome === 'served') return answer.value;
      return node(context);
    };

    const sampled = async (context: unknown) => {
      record('parity', req);
      const value = await node(context);
      try {
        shadow(forwarded, rawInput, value, config.parityRate);
      } catch {
        /* never let the sample reach the page */
      }
      return value;
    };

    // The helpers' own `prefetchInfinite` opens its `ssr.prefetch` span; this route bypasses it.
    return withSsrPrefetchSpan(
      'image.getInfinite',
      'prefetchInfinite',
      input,
      () =>
        ssg.queryClient.prefetchInfiniteQuery({
          ...options,
          queryFn: parity ? sampled : served,
          initialPageParam: null,
        } as never),
      parity ? 'feed-go-parity' : 'feed-go'
    );
  }

  /**
   * A page's plain query prefetch (`ssg.<procedure>.prefetch(input)`), asking feed-go first when the
   * procedure's flag says so (SSR_QUERY_PROCEDURES). The query is built from tRPC's own
   * `queryOptions` for the same input and fetched by the same `queryClient.prefetchQuery`, so the key,
   * the cached value and the dehydrate step are the helper's; only its `queryFn` asks feed-go first.
   * Every way out that is not a served answer runs Node's resolver (see the module doc). No parity
   * sample and no bot-cache skip (see the module doc). With `assertViewer`, the page's own viewer (its
   * user id, or `anon`) is sent as FEED_GO_SSR_VIEWER_HEADER, so a procedure whose answer is the
   * viewer's own is handed back when feed-go resolves the session differently. Resolves when the query
   * has settled; never rejects for a feed-go failure.
   */
  async function prefetchQuery<TInput>({
    procedure,
    pageHeaders,
    assertViewer,
    viewerServed,
    onServed,
    queryClient,
    helper,
    req,
    session,
    input,
  }: PrefetchQueryArgs<TInput>): Promise<void> {
    // An undefined input is not passed at all, exactly as the page's `prefetch()` call.
    const plain = () =>
      input === undefined
        ? (helper.prefetch as () => Promise<void>)()
        : helper.prefetch(input as never);
    if (!config.url) return plain();
    const note = (outcome: FeedGoSsrPrefetchOutcome, reason?: string) =>
      record(outcome, req, reason, procedure);

    let forwarded: ForwardedRequestLike;
    let options: { queryKey: unknown; queryFn?: unknown };
    let url: string;
    let rawInput: string;
    try {
      forwarded = { headers: req.headers, query: queryOf(req.url) };
      if (hasApiCredential(forwarded)) {
        note('skipped_credential');
        return plain();
      }
      if (!queryEnabled(procedure, ssrRolloutEntityId(session, random))) {
        note('flag_off');
        return plain();
      }
      if (viewerServed === false) {
        note('skipped_viewer');
        return plain();
      }
      options = helper.queryOptions(input as never);
      url = ssrServeUrl(config.url, procedure);
      // The raw tRPC `input` as the web client sends it (feed-go's trpc.ParseInput reads this); none
      // for a procedure called without one (an empty `input`, as tRPC reads an absent one).
      rawInput = input === undefined ? '' : JSON.stringify(superjson.serialize(input));
    } catch {
      return plain();
    }
    const nodeQueryFn = options.queryFn;
    if (typeof nodeQueryFn !== 'function') return plain();
    const node = (context: unknown) => (nodeQueryFn as (context: unknown) => unknown)(context);

    const served = async (context: unknown) => {
      if (inFlight >= config.maxInFlight) {
        note('overload');
        return node(context);
      }
      inFlight++;
      let answer: FeedGoSsrAnswer;
      try {
        const headers = { ...pickShadowHeaders(forwarded), ...pageHeaders };
        if (assertViewer) {
          const id = session?.user?.id;
          headers[FEED_GO_SSR_VIEWER_HEADER] = id != null ? String(id) : 'anon';
        }
        answer = await ask(JSON.stringify({ input: rawInput, headers }), req, url, procedure);
      } finally {
        inFlight--;
      }
      note(answer.outcome, 'reason' in answer ? answer.reason : undefined);
      if (answer.outcome === 'served') {
        onServed?.();
        return answer.value;
      }
      return node(context);
    };

    return withSsrPrefetchSpan(
      procedure,
      'prefetch',
      input,
      () => queryClient.prefetchQuery({ ...options, queryFn: served } as never),
      'feed-go'
    );
  }

  /**
   * `hiddenPreferences.getHidden` (prefetchHiddenPreferencesForSsr): the wire shape named from the
   * request's own `features` (FEED_GO_SSR_HIDDEN_PREFS_SHAPE_HEADER), and the page's viewer always sent
   * (`assertViewer`).
   */
  function prefetchHiddenPreferences(args: PrefetchHiddenPreferencesArgs): Promise<void> {
    if (!args.ssg) return Promise.resolve();
    return prefetchQuery({
      procedure: 'hiddenPreferences.getHidden',
      pageHeaders: {
        [FEED_GO_SSR_HIDDEN_PREFS_SHAPE_HEADER]: args.features?.hiddenPrefsCompact
          ? 'compact'
          : 'legacy',
      },
      assertViewer: true,
      queryClient: args.ssg.queryClient,
      helper: args.ssg.hiddenPreferences.getHidden,
      req: args.req,
      session: args.session,
      input: undefined,
    });
  }

  /**
   * `image.getGenerationData` (prefetchGenerationDataForSsr): the page's viewer always sent
   * (`assertViewer`: the answer is the viewer's own, the owner's view and blocks included), and asked
   * only for a signed-in page whose session is not a moderator's (`viewerServed`): feed-go hands back a
   * signed-out viewer and a moderator by name, so asking would only cost the round trip.
   */
  function prefetchGenerationData<TInput>(args: PrefetchGenerationDataArgs<TInput>): Promise<void> {
    const user = args.session?.user;
    return prefetchQuery({
      procedure: 'image.getGenerationData',
      assertViewer: true,
      viewerServed: !!user && !user.isModerator,
      onServed: args.onServed,
      queryClient: args.ssg.queryClient,
      helper: args.ssg.image.getGenerationData,
      req: args.req,
      session: args.session,
      input: args.input,
    });
  }

  return {
    prefetchImageInfinite,
    prefetchQuery,
    prefetchHiddenPreferences,
    prefetchGenerationData,
    ask,
    inFlight: () => inFlight,
  };
}

export type FeedGoSsrPrefetch = ReturnType<typeof createFeedGoSsrPrefetch>;

/** Runs a metrics call once the (lazily loaded) metrics module is there. Never throws. */
function withMetrics(fn: (m: typeof SsrPrefetchMetrics) => void): void {
  void import('~/server/prom/feed-go-ssr-prefetch.metrics')
    .then((m) => {
      try {
        fn(m);
      } catch {
        /* never throw from telemetry */
      }
    })
    .catch(() => undefined);
}

let instance: FeedGoSsrPrefetch | undefined;

function getInstance(): FeedGoSsrPrefetch {
  instance ??= createFeedGoSsrPrefetch({
    config: readFeedGoSsrPrefetchConfig(),
    enabled: (entityId) =>
      isFliptSync(FLIPT_FEATURE_FLAGS.FEED_GO_SSR_PREFETCH_INFINITE, entityId) === true,
    queryEnabled: (procedure, entityId) =>
      isFliptSync(SSR_QUERY_PROCEDURES[procedure], entityId) === true,
    // The shadow sampler pulls prom-client, so it is loaded only when a sample is posted.
    shadow: (req, input, value, sampledAt) =>
      void import('~/server/trpc/feed-go-shadow')
        .then((m) => m.sampleFeedGoShadowSsrPrefetch(req, input, value, sampledAt))
        .catch(() => undefined),
    record: (outcome, req, reason, procedure = 'image.getInfinite') =>
      withMetrics((m) => m.recordFeedGoSsrPrefetch(procedure, outcome, req, reason)),
    observeCall: (outcome, req, seconds, procedure = 'image.getInfinite') =>
      withMetrics((m) => m.observeFeedGoSsrCall(procedure, outcome, req, seconds)),
  });
  return instance;
}

/** Tests only: rebuild the process instance from the current env on next use. */
export function resetFeedGoSsrPrefetchForTests() {
  instance = undefined;
}

/**
 * A page's `image.getInfinite` prefetch: `ssg.image.getInfinite.prefetchInfinite(input)`, or the same
 * query answered by feed-go (see the module doc).
 */
export function prefetchImageInfiniteForSsr<TInput>(
  args: PrefetchImageInfiniteArgs<TInput>
): Promise<void> {
  return getInstance().prefetchImageInfinite(args);
}

/** The page helpers a `hiddenPreferences.getHidden` prefetch uses: the helper and its query client. */
export type SsrHiddenPreferencesHelpers = {
  queryClient: PrefetchQueryArgs<unknown>['queryClient'];
  hiddenPreferences: { getHidden: SsrQueryHelper };
};

/** A page's `hiddenPreferences.getHidden` prefetch (prefetchHiddenPreferencesForSsr). */
export type PrefetchHiddenPreferencesArgs = {
  ssg: SsrHiddenPreferencesHelpers | undefined | null;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  /** The request's evaluated flags (the object the procedure's context reads). */
  features: { hiddenPrefsCompact?: boolean } | null | undefined;
};

/**
 * A page's `hiddenPreferences.getHidden` prefetch: `ssg.hiddenPreferences.getHidden.prefetch()`, or the
 * same query answered by feed-go behind `feed-go-ssr-prefetch-hidden-prefs` (default off: exactly
 * `prefetch`). No `ssg` (a page whose helpers are not built): nothing, as `ssg?.…prefetch()` does.
 *
 * `features` are the request's evaluated flags, the same object the procedure's own context reads: with
 * `hiddenPrefsCompact` on Node answers the compact shape, so the page asks feed-go for `compact`, else
 * `legacy` (FEED_GO_SSR_HIDDEN_PREFS_SHAPE_HEADER). feed-go reads no flag of its own for this.
 */
export function prefetchHiddenPreferencesForSsr(
  args: PrefetchHiddenPreferencesArgs
): Promise<void> {
  return getInstance().prefetchHiddenPreferences(args);
}

/** The page helpers a `user.getCreator` prefetch uses: the helper and its query client. */
export type SsrUserCreatorHelpers = {
  queryClient: PrefetchQueryArgs<unknown>['queryClient'];
  user: { getCreator: SsrQueryHelper };
};

/**
 * A page's `user.getCreator` prefetch: `ssg.user.getCreator.prefetch(input)`, or the same query
 * answered by feed-go behind `feed-go-ssr-prefetch-user-creator` (default off: exactly `prefetch`).
 */
export function prefetchUserCreatorForSsr<TInput>(args: {
  ssg: SsrUserCreatorHelpers;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  input: TInput;
}): Promise<void> {
  return getInstance().prefetchQuery({
    procedure: 'user.getCreator',
    queryClient: args.ssg.queryClient,
    helper: args.ssg.user.getCreator,
    req: args.req,
    session: args.session,
    input: args.input,
  });
}

/** The page helpers an `image.getGenerationData` prefetch uses: the helper and its query client. */
export type SsrGenerationDataHelpers = {
  queryClient: PrefetchQueryArgs<unknown>['queryClient'];
  image: { getGenerationData: SsrQueryHelper };
};

/** An `image.getGenerationData` prefetch (prefetchGenerationDataForSsr). */
export type PrefetchGenerationDataArgs<TInput> = {
  ssg: SsrGenerationDataHelpers;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  input: TInput;
  /** PrefetchQueryArgs.onServed: the procedure middleware's in-place effect on `input`. */
  onServed?: () => void;
};

/**
 * The image page's `image.getGenerationData` prefetch: `ssg.image.getGenerationData.prefetch(input)`, or
 * the same query answered by feed-go behind `feed-go-ssr-prefetch-generation-data` (default off: exactly
 * `prefetch`), for a signed-in non-moderator page only (see the factory's prefetchGenerationData). Any
 * hand-back (an on-site image's among them), timeout or failure runs Node's resolver.
 */
export function prefetchGenerationDataForSsr<TInput>(
  args: PrefetchGenerationDataArgs<TInput>
): Promise<void> {
  return getInstance().prefetchGenerationData(args);
}
