import superjson from 'superjson';
import { FLIPT_FEATURE_FLAGS, isFliptSync } from '~/server/flipt/client';
import type * as SsrPrefetchMetrics from '~/server/prom/feed-go-ssr-prefetch.metrics';
import type { ForwardedRequestLike } from '~/server/trpc/feed-go-forwarded-headers';
import { hasApiCredential, pickShadowHeaders } from '~/server/trpc/feed-go-forwarded-headers';
import { envNumber } from '~/server/utils/shadow-sampler';
import { ssrRolloutEntityId } from '~/server/utils/ssr-rollout-entity';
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
 * - **Serving** (`FEED_GO_SSR_PREFETCH_INFINITE=true` and the `feed-go-ssr-prefetch-infinite` flag on
 *   for the request's entity: the user id, or one of the anonymous buckets): the `queryFn` POSTs the
 *   input and the forwarded headers (`feed-go-forwarded-headers.ts`: the session cookies only, host,
 *   region, the verified-crawler header the bot-detection middleware decided) and, on a served
 *   answer, returns its superjson envelope decoded. On anything else (a hand-back, a 404 from a
 *   feed-go without the endpoint, any other status, a timeout, a failure, an answer that does not
 *   decode) it runs tRPC's own `queryFn`, Node's resolver exactly as today: a failure costs one round
 *   trip, never a missing prefetch.
 * - **Parity** (`FEED_GO_SSR_PREFETCH_PARITY_RATE`, default 0, at most
 *   `FEED_GO_SSR_PREFETCH_PARITY_MAX_IN_FLIGHT` at once, whatever the flag says): Node's resolver seeds
 *   the state, feed-go is asked in parallel, and once both have answered the two values are compared
 *   off the request path (`compareParity`). Only counted, never logged: a page body never leaves here.
 * - **Off** (the default: the switch off and no parity rate, or `FEED_GO_SHADOW_URL` unset): the
 *   page's call is `ssg.image.getInfinite.prefetchInfinite(input)` unchanged.
 *
 * A request carrying an API credential is never sent (feed-go would only hand it back:
 * `skipped_credential`). Counted on `civitai_app_feed_go_ssr_prefetch_total`,
 * `civitai_app_feed_go_ssr_prefetch_parity_total` and `civitai_app_feed_go_ssr_prefetch_call_seconds`
 * (the metrics module is loaded lazily: this file is imported by pages). A served prefetch is not a
 * Node resolver call, so it is absent from `civitai_app_ssr_prefetch_calls_total`.
 *
 * 🔴 The forwarded session cookie is a bearer credential: `FEED_GO_SHADOW_URL` must be feed-go's
 * in-cluster internal listener, never a public hostname.
 */

type FeedGoSsrCallOutcome = SsrPrefetchMetrics.FeedGoSsrCallOutcome;
type FeedGoSsrPrefetchOutcome = SsrPrefetchMetrics.FeedGoSsrPrefetchOutcome;
type FeedGoSsrPrefetchParityResult = SsrPrefetchMetrics.FeedGoSsrPrefetchParityResult;

export const FEED_GO_SSR_SERVE_INFINITE_PATH = '/internal/serve/image.getInfinite';
/** feed-go's answer header naming who answered (`go`: served; `node`: handed back). */
export const FEED_GO_SERVED_BY_HEADER = 'x-feed-go-served';
/** feed-go's hand-back reason header. */
export const FEED_GO_HANDBACK_REASON_HEADER = 'x-feed-go-handback-reason';

export const SSR_PREFETCH_DEFAULT_TIMEOUT_MS = 2_000;
export const SSR_PREFETCH_MAX_TIMEOUT_MS = 10_000;
export const SSR_PREFETCH_DEFAULT_PARITY_MAX_IN_FLIGHT = 4;

export type FeedGoSsrPrefetchConfig = {
  /** The SSR serve endpoint's URL, or undefined (off). */
  url: string | undefined;
  /** `FEED_GO_SSR_PREFETCH_INFINITE` (`true` or `1`): serve behind the flag. */
  serve: boolean;
  timeoutMs: number;
  /** The fraction of prefetches taken for the parity compare (0 = none). */
  parityRate: number;
  parityMaxInFlight: number;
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
    serve: ['true', '1'].includes((env.FEED_GO_SSR_PREFETCH_INFINITE ?? '').trim().toLowerCase()),
    timeoutMs: Math.round(
      envNumber(
        env.FEED_GO_SSR_PREFETCH_TIMEOUT_MS,
        SSR_PREFETCH_DEFAULT_TIMEOUT_MS,
        1,
        SSR_PREFETCH_MAX_TIMEOUT_MS
      )
    ),
    parityRate: envNumber(env.FEED_GO_SSR_PREFETCH_PARITY_RATE, 0, 0, 1),
    parityMaxInFlight: Math.floor(
      envNumber(
        env.FEED_GO_SSR_PREFETCH_PARITY_MAX_IN_FLIGHT,
        SSR_PREFETCH_DEFAULT_PARITY_MAX_IN_FLIGHT,
        1,
        64
      )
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

/** The page request: its headers and target (the `?token=` check reads the query). */
export type SsrPrefetchRequest = {
  url?: string;
  headers: Record<string, string | string[] | undefined>;
};

export type PrefetchImageInfiniteArgs<TInput> = {
  ssg: SsrImageInfiniteHelpers;
  req: SsrPrefetchRequest;
  session?: Pick<Session, 'user'> | null;
  input: TInput;
};

export type FeedGoSsrPrefetchDeps = {
  config: FeedGoSsrPrefetchConfig;
  /** The `feed-go-ssr-prefetch-infinite` flag for an entity. */
  enabled: (entityId: string) => boolean;
  fetch?: typeof fetch;
  random?: () => number;
  /** Milliseconds clock for the call duration (production: `performance.now`). */
  now?: () => number;
  /** Runs a parity compare after both answers (production: `setImmediate`). */
  schedule?: (fn: () => void) => void;
  record?: (outcome: FeedGoSsrPrefetchOutcome, reason?: string) => void;
  recordParity?: (result: FeedGoSsrPrefetchParityResult) => void;
  observeCall?: (outcome: FeedGoSsrCallOutcome, seconds: number) => void;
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

type Serialized = { json: unknown; values?: unknown };

/**
 * `value` as superjson writes it: its JSON and its value annotations (Dates, undefined, ...). The
 * shared-reference annotations and the format version are left out: they change no value.
 */
function serializedForCompare(value: unknown): Serialized {
  const out = superjson.serialize(value) as { json: unknown; meta?: { values?: unknown } };
  const values = out.meta?.values;
  return values === undefined ? { json: out.json } : { json: out.json, values };
}

/** JSON text of `value` with every object's keys sorted, so key order never reads as a difference. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[k] = (v as Record<string, unknown>)[k];
      }
      return sorted;
    }
    return v;
  });
}

/** The page's item ids (`json.items[].id`), or null when it has no such list. */
function itemIds(json: unknown): unknown[] | null {
  const items = (json as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const ids: unknown[] = [];
  for (const item of items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id !== 'number' && typeof id !== 'string') return null;
    ids.push(id);
  }
  return ids;
}

function sameMultiset(a: unknown[], b: unknown[]) {
  if (a.length !== b.length) return false;
  const counts = new Map<unknown, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  for (const x of b) {
    const n = counts.get(x);
    if (!n) return false;
    counts.set(x, n - 1);
  }
  return true;
}

/**
 * Node's resolver value against feed-go's decoded value: `match` when both write the same superjson
 * (keys in any order, shared references aside); else by the page's item ids, `membership` (another
 * set), `order` (the same set in another order) or `fields` (the same ids in the same order, or no
 * item list: something else differs).
 */
export function compareParity(
  node: unknown,
  go: unknown
): 'match' | 'fields' | 'order' | 'membership' {
  const n = serializedForCompare(node);
  const g = serializedForCompare(go);
  if (canonical(n) === canonical(g)) return 'match';
  const ni = itemIds(n.json);
  const gi = itemIds(g.json);
  if (ni && gi) {
    if (!sameMultiset(ni, gi)) return 'membership';
    if (ni.some((id, i) => id !== gi[i])) return 'order';
  }
  return 'fields';
}

const PARITY_RESULT_OF: Record<
  Exclude<FeedGoSsrCallOutcome, 'served'>,
  FeedGoSsrPrefetchParityResult
> = {
  fallback: 'unsupported',
  not_found: 'not_found',
  rejected: 'rejected',
  timeout: 'timeout',
  error: 'error',
};

export function createFeedGoSsrPrefetch(deps: FeedGoSsrPrefetchDeps) {
  const { config, enabled } = deps;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const random = deps.random ?? Math.random;
  const now = deps.now ?? (() => performance.now());
  const schedule = deps.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const record = deps.record ?? (() => undefined);
  const recordParity = deps.recordParity ?? (() => undefined);
  const observeCall = deps.observeCall ?? (() => undefined);
  let parityInFlight = 0;

  /** POST one prefetch to feed-go and read its answer. Never throws. */
  async function ask(body: string): Promise<FeedGoSsrAnswer> {
    const started = now();
    const answer = await (async (): Promise<FeedGoSsrAnswer> => {
      try {
        const res = await doFetch(config.url!, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(config.timeoutMs),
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
    observeCall(answer.outcome, (now() - started) / 1000);
    return answer;
  }

  /**
   * The page's `ssg.image.getInfinite.prefetchInfinite(input)`, asking feed-go first when the
   * switch, the flag or the parity rate says so (see the module doc). Resolves when the query has
   * settled, as `prefetchInfinite` does; never rejects for a feed-go failure.
   */
  async function prefetchImageInfinite<TInput>({
    ssg,
    req,
    session,
    input,
  }: PrefetchImageInfiniteArgs<TInput>): Promise<void> {
    const getInfinite = ssg.image.getInfinite;
    const plain = () => getInfinite.prefetchInfinite(input as never);
    if (!config.url || (!config.serve && config.parityRate <= 0)) return plain();

    let forwarded: ForwardedRequestLike;
    let options: { queryKey: unknown; queryFn?: unknown };
    let parity = false;
    try {
      forwarded = { headers: req.headers, query: queryOf(req.url) };
      if (hasApiCredential(forwarded)) {
        record('skipped_credential');
        return plain();
      }
      if (config.parityRate > 0 && random() < config.parityRate) {
        if (parityInFlight < config.parityMaxInFlight) parity = true;
        else recordParity('dropped_overload');
      }
      if (!parity) {
        if (!config.serve) return plain();
        if (!enabled(ssrRolloutEntityId(session))) {
          record('flag_off');
          return plain();
        }
      }
      options = getInfinite.infiniteQueryOptions(input as never);
    } catch {
      return plain();
    }
    const nodeQueryFn = options.queryFn;
    if (typeof nodeQueryFn !== 'function') return plain();
    const node = (context: unknown) => (nodeQueryFn as (context: unknown) => unknown)(context);

    let body: string;
    try {
      body = JSON.stringify({
        input: JSON.stringify(superjson.serialize(input)),
        headers: pickShadowHeaders(forwarded),
      });
    } catch {
      return plain();
    }

    const served = async (context: unknown) => {
      const answer = await ask(body);
      record(answer.outcome, 'reason' in answer ? answer.reason : undefined);
      if (answer.outcome === 'served') return answer.value;
      return node(context);
    };

    const compared = async (context: unknown) => {
      record('parity');
      parityInFlight++;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        parityInFlight--;
      };
      const go = ask(body);
      let value: unknown;
      try {
        value = await node(context);
      } catch (err) {
        recordParity('node_error');
        void go.finally(release);
        throw err;
      }
      void go.then((answer) =>
        schedule(() => {
          try {
            recordParity(
              answer.outcome === 'served'
                ? compareParity(value, answer.value)
                : PARITY_RESULT_OF[answer.outcome]
            );
          } catch {
            recordParity('error');
          } finally {
            release();
          }
        })
      );
      return value;
    };

    return ssg.queryClient.prefetchInfiniteQuery({
      ...options,
      queryFn: parity ? compared : served,
      initialPageParam: null,
    } as never);
  }

  return { prefetchImageInfinite, ask, parityInFlight: () => parityInFlight };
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
    record: (outcome, reason) =>
      withMetrics((m) => m.recordFeedGoSsrPrefetch('image.getInfinite', outcome, reason)),
    recordParity: (result) =>
      withMetrics((m) => m.recordFeedGoSsrPrefetchParity('image.getInfinite', result)),
    observeCall: (outcome, seconds) =>
      withMetrics((m) => m.observeFeedGoSsrCall('image.getInfinite', outcome, seconds)),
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
