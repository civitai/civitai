import { AsyncLocalStorage } from 'node:async_hooks';
import superjson from 'superjson';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import {
  FEED_GO_SHADOW_ENDPOINTS,
  recordFeedGoProbeOutcome,
  recordFeedGoShadowEncode,
  recordFeedGoShadowOutcome,
  type FeedGoProbeOutcome,
  type FeedGoShadowEndpoint,
  type FeedGoShadowOutcome,
} from '~/server/prom/feed-go-shadow.metrics';
import {
  FEED_GO_FORWARDED_HEADERS as COPIED_HEADERS,
  hasApiCredential,
  headerValue,
  pickShadowHeaders,
} from '~/server/trpc/feed-go-forwarded-headers';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';
import { createPerSecondBuckets, envNumber } from '~/server/utils/shadow-sampler';
import { isFeedGoParityReplay } from '~/server/trpc/feed-go-parity-replay';

/**
 * Shadow sampler for the Go feed service (see its DESIGN.md): after Node has answered a sampled
 * request, mirror what Node saw and what it answered to that service's internal compare endpoint.
 * Node keeps serving every request. Each mirrored route is behind its own flag:
 *
 * - `image.getInfinite` (tRPC; flag `feed-go-shadow-infinite`): the raw `input` and the superjson
 *   envelope the transformer wrote, captured in an AsyncLocalStorage scope, posted to its own
 *   compare path (`feed_endpoint="infinite"`);
 * - `model.getAssociatedResourcesCardData` (tRPC; flag `feed-go-shadow-model-associated`): the same
 *   capture, posted to its own compare path (`feed_endpoint="model-associated"`). A signed-in browser
 *   batches it when `trpcBatching` is on for that user, and a batched call is never sampled.
 *
 * No REST route is mirrored any more: `GET /api/v1/images` and both `GET /api/v1/models` routes (the
 * list and `[id]`) were the REST samples, and the Node implementation of each is deleted, so the REST
 * sampling (its REST entry point and body capture, its REST response-header list and its
 * `skipped_credential` outcome) went with the last of them, the list.
 *
 * Corpus-only samples (`FEED_GO_SHADOW_CORPUS_ONLY_RATE`, default 0: off; feed-go DESIGN.md §19.6
 * T4): a further fraction of the sampled credentialed `image.getInfinite` requests (in place of
 * their shadow sample) is posted with the credential taken out (`corpusOnly`), for feed-go's eval
 * capture only. See `corpusOnly`.
 *
 * Off unless ALL of these hold: `FEED_GO_SHADOW_URL` is set; `FEED_GO_SHADOW_SAMPLE_RATE` is > 0;
 * the route's Flipt flag is on (unknown or uninitialized reads as off). Every route shares the
 * sample rate and the in-flight cap; each has its own per-second bucket of the same size, so one
 * route cannot drain another's tokens.
 *
 * Why the per-second token bucket (`FEED_GO_SHADOW_MAX_PER_SECOND`): the send happens after the
 * response, but encoding the page (`JSON.stringify`, plus `superjson.serialize` for a devalue
 * response) is synchronous on the event loop every other request shares, and the in-flight cap
 * does not bound it (a slot frees as soon as the compare endpoint answers).
 *
 * Every sample carries `sampleRate`, the effective rate it was taken at (`effectiveRate`): feed-go's
 * eval capture weighs it by 1 / that rate.
 *
 * Forwarded: the raw `input`, the headers the answer depends on, and the SESSION cookies only
 * (the compare side re-verifies their signature). An API credential is forwarded only as the
 * literal `present`, because the answer depends on whether one was sent, never on its value.
 *
 * 🔴 The forwarded session cookie is a bearer credential: `FEED_GO_SHADOW_URL` must be an
 * in-cluster address, never a public hostname.
 *
 * `image.getImagesAsPostsInfinite`, `model.getAll`, site search (`POST /api/search/*`),
 * `GET /api/v1/images` and both `GET /api/v1/models` routes are not mirrored: the Node implementation of each is deleted (the procedures
 * and the routes forward to the Go feed service, feed-go-forwarder.ts), so there is no Node answer to
 * compare. None of them is probed either: there is no Node compute for a probe to run ahead of.
 *
 * Go-first probe (flag `feed-go-gofirst-probe`, default off; feed-go DESIGN.md "Go-first probe"):
 * for a sampled `image.getInfinite` request, at the START of the request — before the
 * handler computes the page and fills the per-entity caches — the route posts the input, the same
 * forwarded headers and the request's start time to feed-go's `/internal/probe/<procedure>`. feed-go
 * resolves the page and checks, read-only, which caches a Go-first serve would have found cold. The
 * shadow comparison cannot see that: its sample is posted after Node has warmed those caches.
 * Fire-and-forget: the POST is started before the handler and never awaited. It runs only for a
 * request the shadow sampler already sampled (so it is inside that sample's per-second token), for
 * a further `FEED_GO_GOFIRST_PROBE_SAMPLE_RATE` fraction of them (default 0: off), takes its own
 * slot under the shared in-flight cap, and has the shadow timeout.
 */

/** A tRPC procedure mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_INFINITE_PROCEDURE = 'image.getInfinite';
export const FEED_GO_SHADOW_INFINITE_PATH = `/internal/shadow/${FEED_GO_SHADOW_INFINITE_PROCEDURE}`;
/** The third tRPC procedure mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE = 'model.getAssociatedResourcesCardData';
export const FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH = `/internal/shadow/${FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE}`;
/** feed-go's Go-first probe path for `image.getInfinite`. */
export const FEED_GO_PROBE_INFINITE_PATH = `/internal/probe/${FEED_GO_SHADOW_INFINITE_PROCEDURE}`;

export const SHADOW_DEFAULT_TIMEOUT_MS = 2_000;
export const SHADOW_MAX_TIMEOUT_MS = 10_000;
export const SHADOW_DEFAULT_MAX_IN_FLIGHT = 8;
export const SHADOW_DEFAULT_MAX_PER_SECOND = 5;

// The headers forwarded with every sample (and their picking) live in `feed-go-forwarded-headers.ts`,
// shared with the SSR prefetch; re-exported here for this module's existing importers.
export { pickShadowHeaders };

/**
 * The response headers mirrored with a sample, for feed-go's status + header comparison
 * (shadow.ComparedHeaders in apps/feed-go): who may cache the answer and how (Cache-Control, Vary),
 * its purge tags (Cache-Tag), whether a Set-Cookie survived (sent as the literal `present`, never
 * its value) and the stale-client signal (x-update-required). Nothing else: the payload stays bounded.
 */
export const FEED_GO_COMPARED_RESPONSE_HEADERS = [
  'cache-control',
  'vary',
  'cache-tag',
  'set-cookie',
  'x-update-required',
] as const;

/** Longest header value mirrored; a longer one is cut (a Cache-Tag list is the only one that grows). */
const RESPONSE_HEADER_MAX_CHARS = 1024;

/** A response's headers as `res.getHeaders()` returns them. */
export type ShadowResponseHeaders = Record<string, string | string[] | number | undefined>;

/** The route's response, read for its headers once the handler has answered. */
export type ShadowResponseLike = {
  getHeaders?: () => ShadowResponseHeaders;
  statusCode?: number;
};

/**
 * The `names` (default FEED_GO_COMPARED_RESPONSE_HEADERS) a response carries, lowercased, each a
 * string (an array joined with `, `, cut at RESPONSE_HEADER_MAX_CHARS); Set-Cookie as `present`.
 * Never throws.
 */
export function pickShadowResponseHeaders(
  headers: ShadowResponseHeaders,
  names: readonly string[] = FEED_GO_COMPARED_RESPONSE_HEADERS
): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const lower: Record<string, ShadowResponseHeaders[string]> = {};
    for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
    for (const name of names) {
      const v = lower[name];
      if (v === undefined) continue;
      const value = Array.isArray(v) ? v.join(', ') : String(v);
      // An empty value is absent, Set-Cookie included: `[]` (no cookie) must not read as present.
      if (value === '') continue;
      out[name] = name === 'set-cookie' ? 'present' : value.slice(0, RESPONSE_HEADER_MAX_CHARS);
    }
  } catch {
    /* observability only */
  }
  return out;
}

export type FeedGoShadowConfig = {
  /** Full compare endpoint URL for `image.getInfinite`, or undefined (disabled). */
  infiniteUrl: string | undefined;
  /** Full compare endpoint URL for `model.getAssociatedResourcesCardData`, or undefined (disabled). */
  modelAssociatedUrl: string | undefined;
  rate: number;
  timeoutMs: number;
  maxInFlight: number;
  /** Samples allowed to BEGIN per second per process (token bucket, burst = one second's worth). */
  maxPerSecond: number;
  /** Full Go-first probe URL for `image.getInfinite`, or undefined (disabled). */
  probeInfiniteUrl: string | undefined;
  /** The fraction of sampled requests that are also probed (0 = none, 1 = every one). */
  probeRate: number;
  /**
   * `FEED_GO_SHADOW_CORPUS_ONLY_RATE` (default 0: off; clamped to [0, 1], junk reads 0): the fraction
   * of sampled `image.getInfinite` requests carrying an API credential that are posted as corpus-only
   * samples (see `corpusOnly`), in place of their shadow sample.
   */
  corpusOnlyRate?: number;
};

type Env = Record<string, string | undefined>;

/**
 * Parse the env. `FEED_GO_SHADOW_URL` is the BASE of feed-go's internal listener (scheme + host +
 * port); the compare path is appended. A value that is not an http(s) URL disables the sampler.
 */
export function readFeedGoShadowConfig(env: Env = process.env): FeedGoShadowConfig {
  let infiniteUrl: string | undefined;
  let modelAssociatedUrl: string | undefined;
  let probeInfiniteUrl: string | undefined;
  const base = env.FEED_GO_SHADOW_URL?.trim();
  if (base) {
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        infiniteUrl = new URL(FEED_GO_SHADOW_INFINITE_PATH, parsed).toString();
        modelAssociatedUrl = new URL(FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH, parsed).toString();
        probeInfiniteUrl = new URL(FEED_GO_PROBE_INFINITE_PATH, parsed).toString();
      }
    } catch {
      infiniteUrl = undefined;
      modelAssociatedUrl = undefined;
      probeInfiniteUrl = undefined;
    }
  }
  return {
    infiniteUrl,
    modelAssociatedUrl,
    probeInfiniteUrl,
    probeRate: envNumber(env.FEED_GO_GOFIRST_PROBE_SAMPLE_RATE, 0, 0, 1),
    corpusOnlyRate: envNumber(env.FEED_GO_SHADOW_CORPUS_ONLY_RATE, 0, 0, 1),
    rate: envNumber(env.FEED_GO_SHADOW_SAMPLE_RATE, 0, 0, 1),
    timeoutMs: Math.round(
      envNumber(env.FEED_GO_SHADOW_TIMEOUT_MS, SHADOW_DEFAULT_TIMEOUT_MS, 1, SHADOW_MAX_TIMEOUT_MS)
    ),
    maxInFlight: Math.floor(
      envNumber(env.FEED_GO_SHADOW_MAX_IN_FLIGHT, SHADOW_DEFAULT_MAX_IN_FLIGHT, 1, 256)
    ),
    maxPerSecond: envNumber(
      env.FEED_GO_SHADOW_MAX_PER_SECOND,
      SHADOW_DEFAULT_MAX_PER_SECOND,
      0.1,
      1000
    ),
  };
}

type ShadowRequestLike = {
  method?: string;
  /** The request target as Node received it (`req.url`); read by the corpus-only sample only. */
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  query: Partial<Record<string, string | string[]>>;
};

/**
 * Words that mark a query pair's name (or its whole text) as a credential's: feed-go's evalcorpus
 * `credentialWords`, which feed-go applies again and refuses a corpus-only sample on (it is the one
 * authority; this copy only keeps Node from sending a sample feed-go would refuse).
 */
const CREDENTIAL_WORDS = [
  'token',
  'secret',
  'password',
  'passwd',
  'cookie',
  'authorization',
  'bearer',
  'apikey',
  'api_key',
  'api-key',
  'credential',
  'session',
] as const;

function isCredentialName(name: string) {
  const l = name.toLowerCase();
  return CREDENTIAL_WORDS.some((w) => l.includes(w));
}

/**
 * One `&`-separated query pair read as URLSearchParams reads it (what the app and the replay read):
 * every valid escape decoded, each invalid one kept as written, `+` a space. `name` is its name,
 * `text` the whole pair decoded (`name=value`, or `name` with no `=`). Decoding escape by escape
 * matters: a pair with one bad escape still decodes the rest, so `decodeURIComponent` (which gives
 * up on the whole string) would miss a key hidden behind an escaped character.
 */
function decodePair(pair: string): { name: string; text: string } {
  const [entry] = [...new URLSearchParams(pair)];
  const [name, value] = entry ?? ['', ''];
  return { name, text: pair.includes('=') ? `${name}=${value}` : name };
}

/** The values of `v`, a parsed query value. */
function queryValues(v: string | string[] | undefined): string[] {
  if (typeof v === 'string') return [v];
  return Array.isArray(v) ? v : [];
}

/**
 * A credentialed request's credential class as the app reads it (feed-go's evalcorpus
 * `credentialClass`): `header` (an Authorization header) or `query` (a non-empty `token` value).
 * Undefined for both at once (feed-go's class would be `header+query`, which a corpus-only sample
 * cannot carry) and for neither (an empty `?token=` is no credential to the app).
 */
function credentialClassOf(req: ShadowRequestLike): 'header' | 'query' | undefined {
  const header = !!headerValue(req.headers.authorization);
  const query = queryValues(req.query.token).some((v) => v !== '');
  if (header === query) return undefined;
  return header ? 'header' : 'query';
}

/**
 * The text a request's credentials are made of, each non-empty: the Authorization header and its
 * key part(s), every `token` value, and every value of a query pair named like a credential. A
 * corpus-only sample drops any query pair holding one and is not sent when its body holds one in
 * any form checked (`leaksSecret`).
 */
function credentialSecrets(req: ShadowRequestLike, rawQuery: string): string[] {
  const out = new Set<string>();
  const auth = headerValue(req.headers.authorization)?.trim();
  if (auth) {
    out.add(auth);
    const parts = auth.split(/\s+/).filter(Boolean);
    for (const p of parts.length > 1 ? parts.slice(1) : parts) out.add(p);
  }
  for (const [k, v] of Object.entries(req.query)) {
    if (isCredentialName(k)) for (const x of queryValues(v)) out.add(x);
  }
  for (const pair of rawQuery.split('&')) {
    const { name, text } = decodePair(pair);
    if (pair.includes('=') && isCredentialName(name)) out.add(text.slice(name.length + 1));
  }
  out.delete('');
  return [...out];
}

/** Whether `text` holds one of `secrets` as written, URI-encoded or JSON-escaped. */
function leaksSecret(text: string, secrets: readonly string[]) {
  return secrets.some(
    (sec) =>
      text.includes(sec) ||
      text.includes(encodeURIComponent(sec)) ||
      text.includes(JSON.stringify(sec).slice(1, -1))
  );
}

/**
 * The effective-rate window (`effectiveRate`): the share of bound checks the per-second bucket and
 * the in-flight cap admitted is counted per endpoint over the current and the previous
 * SAMPLE_RATE_WINDOW_MS window (so 60 to 120 s), and the configured rate is used alone while those
 * hold fewer than SAMPLE_RATE_MIN_OBSERVATIONS checks (a share of a handful is noise).
 */
export const SAMPLE_RATE_WINDOW_MS = 60_000;
export const SAMPLE_RATE_MIN_OBSERVATIONS = 20;

type Captured = { envelope: unknown } | { data: unknown };

/**
 * The endpoints a corpus-only sample is sent for (`corpusOnly`; feed-go's corpusOnlyEndpoints, which
 * also names `v1-models-id`: its Node implementation is deleted, so this app sends none for it).
 */
const CORPUS_ONLY_ENDPOINTS: ReadonlySet<FeedGoShadowEndpoint> = new Set<FeedGoShadowEndpoint>([
  'infinite',
]);

export type FeedGoShadowSample = {
  endpoint: FeedGoShadowEndpoint;
  /** Whether this sample holds an in-flight slot (a corpus-only sample takes it in `takeSlot`). */
  holdsSlot: boolean;
  /** The tRPC `input`. */
  input: string;
  headers: Record<string, string>;
  /** When the route began the request, epoch milliseconds (fractional); the probe sends it. */
  startedAt?: number;
  /** Whether the Go-first probe was already started for this sample (at most once). */
  probed?: boolean;
  /**
   * `ssr`: a page-prefetch sample (`sampleSsrPrefetch`), posted with `source: 'ssr'` so feed-go counts
   * it apart from the /api/trpc samples (its feed_go_ssr_shadow_* families). Absent otherwise.
   */
  source?: 'ssr';
  captured?: Captured;
  /** Node's compared response headers, set in `finish`. */
  responseHeaders?: Record<string, string>;
  /** The effective rate this sample was taken at, set when it is admitted (`effectiveRate`). */
  sampleRate?: number;
  done: boolean;
};

export type FeedGoShadowDeps = {
  config: FeedGoShadowConfig;
  /** The `feed-go-shadow-infinite` flag (absent: `image.getInfinite` is never sampled). */
  enabledInfinite?: () => boolean;
  /**
   * The `feed-go-shadow-model-associated` flag (absent: `model.getAssociatedResourcesCardData` is
   * never sampled).
   */
  enabledModelAssociated?: () => boolean;
  random?: () => number;
  fetch?: typeof fetch;
  record?: (outcome: FeedGoShadowOutcome, endpoint: FeedGoShadowEndpoint) => void;
  /** Counts the encode work one send paid (seconds of synchronous CPU, bytes of body). */
  recordEncode?: (seconds: number, bytes: number, endpoint: FeedGoShadowEndpoint) => void;
  /** Milliseconds clock for the per-second budget (production: `performance.now`). */
  now?: () => number;
  /** Runs the send after the request (production: `setImmediate`). */
  schedule?: (fn: () => void) => void;
  /** The `feed-go-gofirst-probe` flag (absent: never probed). */
  enabledProbe?: () => boolean;
  /** Counts a probe's outcome. */
  recordProbe?: (outcome: FeedGoProbeOutcome, endpoint: FeedGoShadowEndpoint) => void;
  /** Epoch milliseconds clock for the probe's start time (production: timeOrigin + now). */
  epochNow?: () => number;
};

/** A sampler instance. The module exports one wired to the env, the flag and the counter. */
export function createFeedGoShadow(deps: FeedGoShadowDeps) {
  const { config } = deps;
  const enabledInfinite = deps.enabledInfinite ?? (() => false);
  const enabledModelAssociated = deps.enabledModelAssociated ?? (() => false);
  const random = deps.random ?? Math.random;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const record = deps.record ?? recordFeedGoShadowOutcome;
  const recordEncode = deps.recordEncode ?? recordFeedGoShadowEncode;
  const now = deps.now ?? (() => performance.now());
  const schedule = deps.schedule ?? ((fn: () => void) => void setImmediate(fn));
  const enabledProbe = deps.enabledProbe ?? (() => false);
  const recordProbe = deps.recordProbe ?? recordFeedGoProbeOutcome;
  const epochNow = deps.epochNow ?? (() => performance.timeOrigin + performance.now());
  const storage = new AsyncLocalStorage<FeedGoShadowSample>();
  let inFlight = 0;
  // A local bucket rather than `createBlockEventRateLimiter`: that one is a keyed, LRU-bounded
  // limiter for App Blocks events defaulting to Date.now; this needs one bucket on a monotonic clock.
  // One bucket per endpoint, each `maxPerSecond`, so a busy route cannot starve another.
  const buckets = createPerSecondBuckets(FEED_GO_SHADOW_ENDPOINTS, config.maxPerSecond, now);
  // The page-prefetch samples (`sampleSsrPrefetch`) have a bucket and an effective-rate window of
  // their own, the same size: neither source's volume moves the other's admitted share or rate.
  const ssrBuckets = createPerSecondBuckets(['infinite'] as const, config.maxPerSecond, now);
  /**
   * Per source and endpoint (`ssr:infinite`, `trpc:<endpoint>`), the bound checks `admit` made and
   * passed, this window and the previous one.
   */
  const admitWindows = new Map<
    string,
    { start: number; checked: number; admitted: number; prevChecked: number; prevAdmitted: number }
  >();

  function release(sample: FeedGoShadowSample) {
    if (sample.done) return;
    sample.done = true;
    if (sample.holdsSlot) {
      sample.holdsSlot = false;
      inFlight--;
    }
  }

  /** The mirrored tRPC procedures: each one's endpoint label, compare URL and flag. */
  const trpcRoutes: Record<
    string,
    { endpoint: FeedGoShadowEndpoint; url: string | undefined; enabled: () => boolean }
  > = {
    [FEED_GO_SHADOW_INFINITE_PROCEDURE]: {
      endpoint: 'infinite',
      url: config.infiniteUrl,
      enabled: enabledInfinite,
    },
    [FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE]: {
      endpoint: 'model-associated',
      url: config.modelAssociatedUrl,
      enabled: enabledModelAssociated,
    },
  };

  /** The compare URL a sample of this endpoint is posted to. */
  function urlOf(endpoint: FeedGoShadowEndpoint) {
    if (endpoint === 'infinite') return config.infiniteUrl;
    return config.modelAssociatedUrl;
  }

  /**
   * Decide whether this request is sampled. Returns the sample (holding one in-flight slot until
   * `finish` / the POST settles) or undefined. Never throws.
   */
  function begin(req: ShadowRequestLike): FeedGoShadowSample | undefined {
    try {
      if (config.rate <= 0) return undefined;
      if ((req.method ?? '').toUpperCase() !== 'GET') return undefined;
      // feed-go's own replay of a request it served (feed-go-parity-replay.ts): it compares that
      // answer itself, so a sample of it would only be a second comparison of the same request.
      if (isFeedGoParityReplay(req.headers)) return undefined;
      // Exactly the mirrored procedures, unbatched (the web client never batches either:
      // NEVER_BATCH_PROCEDURES in src/utils/trpc.ts).
      const procedure = req.query.trpc;
      if (typeof procedure !== 'string' || req.query.batch !== undefined) return undefined;
      const route = Object.prototype.hasOwnProperty.call(trpcRoutes, procedure)
        ? trpcRoutes[procedure]
        : undefined;
      if (!route?.url) return undefined;
      const input = req.query.input;
      if (input !== undefined && typeof input !== 'string') return undefined;
      if (!route.enabled()) return undefined;
      if (random() >= config.rate) return undefined;
      // feed-go hands every credentialed tRPC sample back (it never looks the key up), so its eval
      // capture never holds one: a fraction is sent corpus-only instead, in place of the sample.
      if (hasApiCredential(req) && corpusOnly(route.endpoint, req)) return undefined;
      const startedAt = epochNow();
      if (!admit(route.endpoint)) return undefined;
      const headers = pickShadowHeaders(req);
      inFlight++;
      return {
        endpoint: route.endpoint,
        holdsSlot: true,
        input: input ?? '',
        headers,
        startedAt,
        sampleRate: effectiveRate(route.endpoint, config.rate),
        done: false,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The bounds: the shared in-flight cap, then the endpoint's per-second bucket. Counts a drop, and
   * counts the check in the endpoint's effective-rate window.
   */
  function admit(endpoint: FeedGoShadowEndpoint, ssr = false): boolean {
    let ok = true;
    if (inFlight >= config.maxInFlight) {
      record('dropped_overload', endpoint);
      ok = false;
    } else if (
      !(ssr && endpoint === 'infinite' ? ssrBuckets.take('infinite') : buckets.take(endpoint))
    ) {
      record('dropped_rate_limit', endpoint);
      ok = false;
    }
    const w = admitWindow(endpoint, ssr);
    w.checked++;
    if (ok) w.admitted++;
    return ok;
  }

  /** The endpoint's effective-rate window, rolled forward to now. */
  function admitWindow(endpoint: FeedGoShadowEndpoint, ssr = false) {
    const t = now();
    const key = `${ssr ? 'ssr' : 'trpc'}:${endpoint}`;
    let w = admitWindows.get(key);
    if (!w) {
      w = { start: t, checked: 0, admitted: 0, prevChecked: 0, prevAdmitted: 0 };
      admitWindows.set(key, w);
    } else if (t - w.start >= SAMPLE_RATE_WINDOW_MS) {
      // The current window becomes the previous one, unless it ended more than a window ago.
      const recent = t - w.start < 2 * SAMPLE_RATE_WINDOW_MS;
      w.prevChecked = recent ? w.checked : 0;
      w.prevAdmitted = recent ? w.admitted : 0;
      w.checked = 0;
      w.admitted = 0;
      w.start = t;
    }
    return w;
  }

  /**
   * The rate a sample of `endpoint` admitted now was effectively taken at: `base` (the configured
   * probability it was selected with) times the share of the endpoint's recent bound checks that
   * passed (SAMPLE_RATE_WINDOW_MS; `base` alone below SAMPLE_RATE_MIN_OBSERVATIONS checks). The
   * share is of checks, not of selections.
   */
  function effectiveRate(endpoint: FeedGoShadowEndpoint, base: number, ssr = false): number {
    const w = admitWindow(endpoint, ssr);
    const checked = w.checked + w.prevChecked;
    if (checked < SAMPLE_RATE_MIN_OBSERVATIONS) return base;
    return (base * (w.admitted + w.prevAdmitted)) / checked;
  }

  /**
   * A corpus-only sample (feed-go DESIGN.md §19.6 T4) of a credentialed request, at
   * FEED_GO_SHADOW_CORPUS_ONLY_RATE of the sampled ones, for the endpoint this app still sends one of
   * (CORPUS_ONLY_ENDPOINTS): `image.getInfinite`, whose shadow sample `begin` would otherwise send.
   * (`/api/v1/models/[id]` was the other, from the REST sampling: its Node implementation is deleted.)
   * Posted to the endpoint's compare URL as `{corpusOnly, credential, sampleRate, input, headers}`
   * (`input` the raw tRPC input):
   *
   * - the credential is taken out of everything sent: no Authorization header and no credential
   *   description, no cookie at all (the session cookie is a credential too), no query pair named
   *   like a credential (`token` in any case or escape) and no pair holding the key's text; only the
   *   headers COPIED_HEADERS names. `credential` is the class it was (`header` / `query`).
   * - Node's answer is never sent and never waited for: the POST is queued now, before the handler
   *   answers, and the handler's capture and finish never see it (the caller returns undefined).
   * - The same bounds as a sample: the in-flight cap and the endpoint's per-second bucket.
   * - `sampleRate`: FEED_GO_SHADOW_SAMPLE_RATE x this rate x the bucket's admitted share.
   *
   * True when it took the request (sent, or dropped and counted); false when the caller goes on as
   * without it (sends its shadow sample): another route, the rate off or not picked, both credential
   * kinds at once, or a body that would still hold the key (`leaksSecret` on the encoded input and
   * headers, the last word; the rest of the body is constants and the rate). feed-go checks again and refuses a sample that still
   * carries any credential (its evalcorpus rules, the authority).
   */
  function corpusOnly(endpoint: FeedGoShadowEndpoint, req: ShadowRequestLike): boolean {
    const rate = config.corpusOnlyRate ?? 0;
    if (!CORPUS_ONLY_ENDPOINTS.has(endpoint) || rate <= 0 || !urlOf(endpoint)) return false;
    if (random() >= rate) return false;
    const credential = credentialClassOf(req);
    if (!credential) return false;
    const target = req.url ?? '';
    const q = target.indexOf('?');
    const rawQuery = q < 0 ? '' : target.slice(q + 1);
    const secrets = credentialSecrets(req, rawQuery);
    const headers: Record<string, string> = {};
    for (const name of COPIED_HEADERS) {
      const v = headerValue(req.headers[name]);
      if (v) headers[name] = v;
    }
    // The tRPC input as the procedure reads it (`req.query.input`, already decoded).
    const raw = req.query.input;
    if (raw !== undefined && typeof raw !== 'string') return false;
    const input = raw ?? '';
    const probe = [JSON.stringify({ input, headers }), input];
    // As feed-go reads it: a key spelled with JSON escapes is plain text once parsed.
    try {
      probe.push(JSON.stringify(JSON.parse(input)));
    } catch {
      // Not JSON: feed-go stores no input it cannot parse.
    }
    if (probe.some((text) => leaksSecret(text, secrets))) return false;
    const sample: FeedGoShadowSample = {
      endpoint,
      holdsSlot: false,
      input,
      headers,
      done: false,
    };
    if (!takeSlot(sample)) return true;
    const body = JSON.stringify({
      corpusOnly: true,
      credential,
      sampleRate: (sample.sampleRate ?? config.rate) * rate,
      input,
      headers,
    });
    schedule(() => post(sample, body, 'corpus_only'));
    return true;
  }

  /**
   * A page prefetch's shadow sample (`feed-go-ssr-prefetch.ts`): Node's resolver answered a page's
   * `image.getInfinite` prefetch in getServerSideProps, so there is no /api/trpc request to sample;
   * the caller hands over what the request path would have captured instead: the raw tRPC `input`
   * (the superjson envelope the web client would send), the page request (for the forwarded headers),
   * the resolver's value and the rate the caller drew this prefetch at (`sampledAt`: the caller has
   * made the draw, this does not draw again; FEED_GO_SHADOW_SAMPLE_RATE is the /api/trpc sampler's and
   * is not read). Posted as an `infinite` sample marked `source: 'ssr'` to feed-go's
   * `/internal/shadow/image.getInfinite`, which counts it apart (feed_go_ssr_shadow_*). Honours the
   * same kill flag (`feed-go-shadow-infinite`): off, nothing is posted. Bounded by the shared
   * in-flight cap and a per-second bucket and effective-rate window of its own (`dropped_*`
   * otherwise), encoded off the request path (`schedule`). No response headers (a prefetch has none:
   * feed-go compares the body alone). A request carrying an API credential is not posted. True when
   * the sample was queued. Never throws.
   */
  function sampleSsrPrefetch(
    req: ShadowRequestLike,
    input: string,
    value: unknown,
    sampledAt: number
  ): boolean {
    try {
      const endpoint: FeedGoShadowEndpoint = 'infinite';
      if (!config.infiniteUrl || !(sampledAt > 0)) return false;
      if (!enabledInfinite()) return false;
      if (hasApiCredential(req)) return false;
      if (!admit(endpoint, true)) return false;
      inFlight++;
      const sample: FeedGoShadowSample = {
        endpoint,
        holdsSlot: true,
        input,
        headers: pickShadowHeaders(req),
        sampleRate: effectiveRate(endpoint, Math.min(1, sampledAt), true),
        source: 'ssr',
        // `data`, not `envelope`: `send` writes it as superjson, as for a devalue response.
        captured: { data: value },
        done: false,
      };
      schedule(() => send(sample));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The Go-first probe for a sampled request of a probed endpoint (`image.getInfinite`): call it at
   * the start of the request, before the handler runs. Starts the POST synchronously (its bytes leave
   * on a later turn of the event loop) and never awaits it; the probe holds its own in-flight slot
   * until the POST settles. At most once per sample. Never throws.
   */
  function probe(sample: FeedGoShadowSample | undefined): void {
    try {
      if (!sample || sample.probed) return;
      // The endpoint probed: `image.getInfinite` (not image.getImagesAsPostsInfinite, model.getAll or
      // `GET /api/v1/images`: the Node implementation of each is deleted).
      const url = sample.endpoint === 'infinite' ? config.probeInfiniteUrl : undefined;
      const rate = config.probeRate;
      if (!url || rate <= 0) return;
      if (!enabledProbe()) return;
      if (random() >= rate) return;
      sample.probed = true;
      if (inFlight >= config.maxInFlight) {
        recordProbe('dropped_overload', sample.endpoint);
        return;
      }
      const body = JSON.stringify({
        input: sample.input,
        headers: sample.headers,
        startedAt: sample.startedAt,
      });
      inFlight++;
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        inFlight--;
      };
      let pending: Promise<Response>;
      try {
        pending = doFetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(config.timeoutMs),
        });
      } catch {
        recordProbe('error', sample.endpoint);
        done();
        return;
      }
      pending
        .then(
          (res) => {
            recordProbe(res.ok ? 'sent' : 'rejected', sample.endpoint);
            res.body?.cancel().catch(() => undefined);
          },
          (err: unknown) => {
            const name = (err as { name?: string } | undefined)?.name;
            recordProbe(
              name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error',
              sample.endpoint
            );
          }
        )
        .catch(() => undefined)
        .finally(done);
    } catch {
      /* never throw from the route */
    }
  }

  /** Run the tRPC handler with the sample in scope, so the serializer can capture its output. */
  function run<T>(sample: FeedGoShadowSample | undefined, fn: () => T): T {
    return sample ? storage.run(sample, fn) : fn();
  }

  /**
   * Called by the server transformer with the payload and what it wrote. Keeps a REFERENCE only:
   * the superjson envelope when one was written, else the payload (a devalue response), which is
   * superjson-encoded later, off the request path. First call wins (one unbatched call serializes
   * one result). Costs one integer compare when no sample is in flight anywhere in the process.
   */
  function capture(data: unknown, written: unknown, wroteDevalue: boolean): void {
    if (inFlight === 0) return;
    try {
      const sample = storage.getStore();
      // The tRPC samples (infinite, model-associated).
      if (!sample || sample.captured || sample.done) return;
      sample.captured = wroteDevalue ? { data } : { envelope: written };
    } catch {
      /* never throw from the serializer */
    }
  }

  function send(sample: FeedGoShadowSample): void {
    const { endpoint } = sample;
    let body: string;
    try {
      const started = now();
      const captured = sample.captured!;
      // No status: only 200s are posted, and feed-go does not compare it.
      const response = {
        ...(sample.responseHeaders ? { responseHeaders: sample.responseHeaders } : {}),
        ...(sample.sampleRate !== undefined ? { sampleRate: sample.sampleRate } : {}),
      };
      const node = 'envelope' in captured ? captured.envelope : superjson.serialize(captured.data);
      body = JSON.stringify({
        input: sample.input,
        headers: sample.headers,
        node,
        ...response,
        ...(sample.source ? { source: sample.source } : {}),
      });
      // Drop the reference to the captured page now that it is encoded: only `body` is needed
      // while the POST is in flight.
      sample.captured = undefined;
      recordEncode((now() - started) / 1000, Buffer.byteLength(body), endpoint);
    } catch {
      record('skipped_encode', endpoint);
      release(sample);
      return;
    }
    post(sample, body, 'sent');
  }

  /** POST a sample's encoded body; counts `ok` on a 2xx, else what went wrong; frees the slot. */
  function post(sample: FeedGoShadowSample, body: string, ok: 'sent' | 'corpus_only'): void {
    const { endpoint } = sample;
    let pending: Promise<Response>;
    try {
      pending = doFetch(urlOf(endpoint)!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      record('error', endpoint);
      release(sample);
      return;
    }
    pending
      .then(
        (res) => {
          record(res.ok ? ok : 'rejected', endpoint);
          // Free the connection; feed-go's 202 has no body worth reading.
          res.body?.cancel().catch(() => undefined);
        },
        (err: unknown) => {
          const name = (err as { name?: string } | undefined)?.name;
          record(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error', endpoint);
        }
      )
      .catch(() => undefined)
      .finally(() => release(sample));
  }

  /**
   * After the handler: queue the POST if Node answered 200 and a body was captured, with the compared
   * response headers (when the route passes them). A response whose headers cannot be read is not
   * sent (`skipped_headers`), so its comparison is not silently lost. Synchronous, returns nothing to
   * await, never throws. (The deferred read on the response's `finish` that the REST samples needed
   * went with the REST sampling.)
   */
  function finish(
    sample: FeedGoShadowSample,
    statusCode: number,
    response?: ShadowResponseLike
  ): void {
    try {
      if (sample.done) return;
      if (statusCode !== 200) {
        record('skipped_status', sample.endpoint);
        release(sample);
        return;
      }
      if (!sample.captured) {
        record('skipped_no_capture', sample.endpoint);
        release(sample);
        return;
      }
      complete(sample, statusCode, response);
    } catch {
      sample.captured = undefined;
      release(sample);
    }
  }

  /** `finish`'s second half, once the response's headers are final. Never throws. */
  function complete(
    sample: FeedGoShadowSample,
    statusCode: number,
    response?: ShadowResponseLike
  ): void {
    try {
      if (sample.done) return;
      if (statusCode !== 200) {
        record('skipped_status', sample.endpoint);
        sample.captured = undefined;
        release(sample);
        return;
      }
      if (typeof response?.getHeaders === 'function') {
        let headers: ShadowResponseHeaders;
        try {
          headers = response.getHeaders();
        } catch {
          record('skipped_headers', sample.endpoint);
          sample.captured = undefined;
          release(sample);
          return;
        }
        sample.responseHeaders = pickShadowResponseHeaders(headers);
      }
      if (!takeSlot(sample)) return;
      schedule(() => send(sample));
    } catch {
      sample.captured = undefined;
      release(sample);
    }
  }

  /**
   * Take a sample's in-flight slot and token now, unless it holds one (a corpus-only sample holds
   * nothing until it is queued). False (and the sample released) when dropped.
   */
  function takeSlot(sample: FeedGoShadowSample): boolean {
    if (sample.holdsSlot) return true;
    if (!admit(sample.endpoint)) {
      sample.captured = undefined;
      release(sample);
      return false;
    }
    inFlight++;
    sample.holdsSlot = true;
    sample.sampleRate = effectiveRate(sample.endpoint, config.rate);
    return true;
  }

  return {
    begin,
    sampleSsrPrefetch,
    probe,
    run,
    capture,
    finish,
    inFlight: () => inFlight,
  };
}

export type FeedGoShadow = ReturnType<typeof createFeedGoShadow>;

let instance: FeedGoShadow | undefined;

function getInstance(): FeedGoShadow {
  instance ??= createFeedGoShadow({
    config: readFeedGoShadowConfig(),
    enabledInfinite: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_INFINITE)
    ),
    enabledModelAssociated: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_MODEL_ASSOCIATED)
    ),
    enabledProbe: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_GOFIRST_PROBE)
    ),
  });
  return instance;
}

/** Tests only: rebuild the process instance from the current env on next use. */
export function resetFeedGoShadowForTests() {
  instance = undefined;
}

/** The instance that began each sample, so its run / finish reach the same in-flight count. */
const owners = new WeakMap<FeedGoShadowSample, FeedGoShadow>();

export function beginFeedGoShadow(req: ShadowRequestLike): FeedGoShadowSample | undefined {
  const owner = getInstance();
  const sample = owner.begin(req);
  if (sample) owners.set(sample, owner);
  return sample;
}

/** A page prefetch's shadow sample (see `sampleSsrPrefetch`). Never throws. */
export function sampleFeedGoShadowSsrPrefetch(
  req: ShadowRequestLike,
  input: string,
  value: unknown,
  sampledAt: number
): boolean {
  try {
    return getInstance().sampleSsrPrefetch(req, input, value, sampledAt);
  } catch {
    return false;
  }
}

/**
 * The Go-first probe for a sampled request (see `probe`): call at the start of the request, before
 * the handler. Never throws, never awaits.
 */
export function probeFeedGoShadow(sample: FeedGoShadowSample | undefined): void {
  if (!sample) return;
  try {
    (owners.get(sample) ?? getInstance()).probe(sample);
  } catch {
    /* never throw from the route */
  }
}

export function runWithFeedGoShadow<T>(sample: FeedGoShadowSample | undefined, fn: () => T): T {
  if (!sample) return fn();
  return (owners.get(sample) ?? getInstance()).run(sample, fn);
}

export function captureFeedGoShadowResponse(data: unknown, written: unknown, devalue: boolean) {
  getInstance().capture(data, written, devalue);
}

export function finishFeedGoShadow(
  sample: FeedGoShadowSample,
  statusCode: number,
  response?: ShadowResponseLike
): void {
  (owners.get(sample) ?? getInstance()).finish(sample, statusCode, response);
}
