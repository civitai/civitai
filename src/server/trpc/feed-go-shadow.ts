import { AsyncLocalStorage } from 'node:async_hooks';
import superjson from 'superjson';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { imagesEndpointSchema } from '~/server/schema/images-endpoint.schema';
import {
  FEED_GO_SHADOW_ENDPOINTS,
  recordFeedGoProbeOutcome,
  recordFeedGoShadowEncode,
  recordFeedGoShadowOutcome,
  type FeedGoProbeOutcome,
  type FeedGoShadowEndpoint,
  type FeedGoShadowOutcome,
  type FeedGoV1ShapeClass,
} from '~/server/prom/feed-go-shadow.metrics';
import {
  FEED_GO_FORWARDED_HEADERS as COPIED_HEADERS,
  hasApiCredential,
  headerValue,
  pickShadowHeaders,
} from '~/server/trpc/feed-go-forwarded-headers';
import { trainingDataListingRulesId } from '~/server/services/training-data-restricted.service';
import { createCachedFlagGate, readFliptSwitch } from '~/server/utils/otel-withspan-gate';
import { createPerSecondBuckets, envNumber } from '~/server/utils/shadow-sampler';
import { isFeedGoParityReplay } from '~/server/trpc/feed-go-parity-replay';

/**
 * Shadow sampler for the Go feed service (see its DESIGN.md): after Node has answered a sampled
 * request, mirror what Node saw and what it answered to that service's internal compare endpoint.
 * Node keeps serving every request. Each mirrored route is behind its own flag:
 *
 * - `image.getImagesAsPostsInfinite` (tRPC; flag `feed-go-shadow`): the raw `input` and the
 *   superjson envelope the transformer wrote, captured in an AsyncLocalStorage scope;
 * - `image.getInfinite` (tRPC; flag `feed-go-shadow-infinite`): the same capture, posted to its
 *   own compare path (`feed_endpoint="infinite"`);
 * - `model.getAll` (tRPC; flag `feed-go-shadow-model-getall`): the same capture, posted to its own
 *   compare path (`feed_endpoint="model-getall"`);
 * - `model.getAssociatedResourcesCardData` (tRPC; flag `feed-go-shadow-model-associated`): the same
 *   capture, posted to its own compare path (`feed_endpoint="model-associated"`). A signed-in browser
 *   batches it when `trpcBatching` is on for that user, and a batched call is never sampled;
 * - the REST routes, `GET /api/v1/images` (flag `feed-go-shadow-v1-images`) and
 *   `GET /api/v1/models` + `GET /api/v1/models/[id]` (one flag, `feed-go-shadow-v1-models`): the raw
 *   query string, the path and the JSON body the handler passed to `res.json`, captured by the
 *   handler itself. A request carrying an API credential is not mirrored (`skipped_credential`):
 *   the body can echo it. The exception, off unless `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS=true`:
 *   an `/api/v1/models/[id]` request whose credential is an Authorization header (never a
 *   `?token=`) is mirrored with a description of it in place of the key
 *   (`feed-go-shadow-credential.ts`: the key's `generateSecretHash`, never the key). The list never.
 *   Corpus-only samples (`FEED_GO_SHADOW_CORPUS_ONLY_RATE`, default 0: off; feed-go DESIGN.md §19.6
 *   T4): a further fraction of the `[id]` requests that would be `skipped_credential`, and of the
 *   sampled credentialed `image.getInfinite` requests (in place of their shadow sample), is posted
 *   with the credential taken out (`corpusOnly`), for feed-go's eval capture only. See `corpusOnly`.
 * - `POST /api/search/*` (flag `feed-go-shadow-site-search`): the request's JSON body, the search
 *   call Node made and the backend's 200 body (both captured by the site-search service), and the
 *   answer Node wrote, so feed-go reshapes the same backend answer for its own viewer and compares
 *   both the call and the answer, without asking the backend again. A request carrying an API
 *   credential is not mirrored.
 *
 * Off unless ALL of these hold: `FEED_GO_SHADOW_URL` is set; `FEED_GO_SHADOW_SAMPLE_RATE` is > 0;
 * the route's Flipt flag is on (unknown or uninitialized reads as off). Every route shares the
 * sample rate and the in-flight cap; each has its own per-second bucket of the same size, so one
 * route cannot drain another's tokens. A REST sample takes its in-flight slot and its token
 * only once the handler has answered 200 (in `finish`): it holds nothing while it runs.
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
 * Go-first probe (flag `feed-go-gofirst-probe`, default off; feed-go DESIGN.md "Go-first probe"):
 * for a sampled `image.getImagesAsPostsInfinite` request, at the START of the request — before the
 * handler computes the page and fills the per-entity caches — the route posts the input, the same
 * forwarded headers and the request's start time to feed-go's `/internal/probe/<procedure>`. feed-go
 * resolves the page and checks, read-only, which caches a Go-first serve would have found cold. The
 * shadow comparison cannot see that: its sample is posted after Node has warmed those caches.
 * Fire-and-forget: the POST is started before the handler and never awaited. It runs only for a
 * request the shadow sampler already sampled (so it is inside that sample's per-second token), for
 * a further `FEED_GO_GOFIRST_PROBE_SAMPLE_RATE` fraction of them (default 0: off), takes its own
 * slot under the shared in-flight cap, and has the shadow timeout. `image.getInfinite` and
 * `model.getAll` are probed the same way; `GET /api/v1/images` too, at
 * `/internal/probe/api/v1/images` with its raw query as `input` and its `path`, at its own rate
 * (`FEED_GO_GOFIRST_PROBE_V1_IMAGES_SAMPLE_RATE`, default 0: off), started where the route decides
 * its sample (after the cheap rejects and the bulkhead slot, before the gallery gates and the search).
 */

export const FEED_GO_SHADOW_PROCEDURE = 'image.getImagesAsPostsInfinite';
export const FEED_GO_SHADOW_PATH = `/internal/shadow/${FEED_GO_SHADOW_PROCEDURE}`;
/** The second tRPC procedure mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_INFINITE_PROCEDURE = 'image.getInfinite';
export const FEED_GO_SHADOW_INFINITE_PATH = `/internal/shadow/${FEED_GO_SHADOW_INFINITE_PROCEDURE}`;
/** The REST route mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_V1_IMAGES_ROUTE = '/api/v1/images';
export const FEED_GO_SHADOW_V1_IMAGES_PATH = `/internal/shadow${FEED_GO_SHADOW_V1_IMAGES_ROUTE}`;
/** The REST model routes (one flag), and feed-go's compare paths for them. */
export const FEED_GO_SHADOW_V1_MODELS_ROUTE = '/api/v1/models';
export const FEED_GO_SHADOW_V1_MODELS_PATH = `/internal/shadow${FEED_GO_SHADOW_V1_MODELS_ROUTE}`;
export const FEED_GO_SHADOW_V1_MODELS_ID_PATH = `${FEED_GO_SHADOW_V1_MODELS_PATH}/id`;
/** The site search route (`POST /api/search/*`, one flag), and feed-go's compare path for it. */
export const FEED_GO_SHADOW_SITE_SEARCH_ROUTE = '/api/search';
export const FEED_GO_SHADOW_SITE_SEARCH_PATH = `/internal/shadow${FEED_GO_SHADOW_SITE_SEARCH_ROUTE}`;
/** The third tRPC procedure mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_MODEL_GET_ALL_PROCEDURE = 'model.getAll';
export const FEED_GO_SHADOW_MODEL_GET_ALL_PATH = `/internal/shadow/${FEED_GO_SHADOW_MODEL_GET_ALL_PROCEDURE}`;
/** The fourth tRPC procedure mirrored under its own flag, and feed-go's compare path for it. */
export const FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE = 'model.getAssociatedResourcesCardData';
export const FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH = `/internal/shadow/${FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE}`;
/** feed-go's Go-first probe path for the procedure. */
export const FEED_GO_PROBE_PATH = `/internal/probe/${FEED_GO_SHADOW_PROCEDURE}`;
/** feed-go's Go-first probe path for `image.getInfinite`. */
export const FEED_GO_PROBE_INFINITE_PATH = `/internal/probe/${FEED_GO_SHADOW_INFINITE_PROCEDURE}`;
/** feed-go's Go-first probe path for `model.getAll`. */
export const FEED_GO_PROBE_MODEL_GET_ALL_PATH = `/internal/probe/${FEED_GO_SHADOW_MODEL_GET_ALL_PROCEDURE}`;
/** feed-go's Go-first probe path for `GET /api/v1/images`. */
export const FEED_GO_PROBE_V1_IMAGES_PATH = `/internal/probe${FEED_GO_SHADOW_V1_IMAGES_ROUTE}`;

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

/**
 * The response headers mirrored with a REST sample (`/api/v1/images`, `/api/v1/models`,
 * `/api/v1/models/[id]`): the list above, plus what the public API's caching and browser access
 * depend on there (shadow.RESTComparedHeaders in apps/feed-go): the ETag Next's `res.json` sets (a
 * cache revalidates with it), the CORS headers the endpoint wrappers set, the config's
 * X-Frame-Options, and the X-Expires an `etag` query can add. The sample says which list it carries
 * (`responseHeaderSet: 'rest'`), so feed-go compares these only when Node sent them.
 */
export const FEED_GO_COMPARED_REST_RESPONSE_HEADERS = [
  ...FEED_GO_COMPARED_RESPONSE_HEADERS,
  'etag',
  'access-control-allow-origin',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-expose-headers',
  'x-frame-options',
  'x-expires',
] as const;

/** Longest header value mirrored; a longer one is cut (a Cache-Tag list is the only one that grows). */
const RESPONSE_HEADER_MAX_CHARS = 1024;

/** A response's headers as `res.getHeaders()` returns them. */
export type ShadowResponseHeaders = Record<string, string | string[] | number | undefined>;

/**
 * The route's response, read for its headers once the handler has answered. A REST sample whose
 * response has not sent its headers yet (`headersSent === false`, with `once`) is read on the
 * response's `finish` instead: see `finish`.
 */
export type ShadowResponseLike = {
  getHeaders?: () => ShadowResponseHeaders;
  statusCode?: number;
  headersSent?: boolean;
  destroyed?: boolean;
  once?(event: 'finish' | 'close', listener: () => void): unknown;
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
  /** Full compare endpoint URL, or undefined (disabled). */
  url: string | undefined;
  /** Full compare endpoint URL for `/api/v1/images`, or undefined (disabled). */
  v1ImagesUrl: string | undefined;
  /** Full compare endpoint URLs for `/api/v1/models` and `/api/v1/models/[id]`. */
  v1ModelsUrl: string | undefined;
  v1ModelsIdUrl: string | undefined;
  /** Full compare endpoint URL for `image.getInfinite`, or undefined (disabled). */
  infiniteUrl: string | undefined;
  /** Full compare endpoint URL for `model.getAll`, or undefined (disabled). */
  modelGetAllUrl: string | undefined;
  /** Full compare endpoint URL for `model.getAssociatedResourcesCardData`, or undefined (disabled). */
  modelAssociatedUrl: string | undefined;
  /** Full compare endpoint URL for `POST /api/search/*`, or undefined (disabled). */
  siteSearchUrl?: string;
  rate: number;
  timeoutMs: number;
  maxInFlight: number;
  /** Samples allowed to BEGIN per second per process (token bucket, burst = one second's worth). */
  maxPerSecond: number;
  /** Full Go-first probe URL, or undefined (disabled). */
  probeUrl: string | undefined;
  /** Full Go-first probe URL for `image.getInfinite`, or undefined (disabled). */
  probeInfiniteUrl: string | undefined;
  /** Full Go-first probe URL for `model.getAll`, or undefined (disabled). */
  probeModelGetAllUrl: string | undefined;
  /** The fraction of sampled requests that are also probed (0 = none, 1 = every one). */
  probeRate: number;
  /** Full Go-first probe URL for `GET /api/v1/images`, or undefined (disabled). */
  probeV1ImagesUrl?: string;
  /**
   * The fraction of sampled `GET /api/v1/images` requests that are also probed
   * (`FEED_GO_GOFIRST_PROBE_V1_IMAGES_SAMPLE_RATE`, default 0: off). Its own rate, so turning the
   * REST probe on is a separate step from the tRPC probes' `FEED_GO_GOFIRST_PROBE_SAMPLE_RATE`.
   */
  probeV1ImagesRate?: number;
  /**
   * `FEED_GO_SHADOW_V1_MODELS_CREDENTIALS` (`true` or `1`; default off): mirror an `[id]`
   * request with an Authorization credential, described rather than forwarded (see the module doc).
   */
  v1ModelsCredentials?: boolean;
  /**
   * `FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS` (`true` or `1`; default off): mirror a `GET /api/v1/images`
   * request with an Authorization credential, described rather than forwarded
   * (`apiCredentialDescriptor`), instead of counting it `skipped_credential`. A `?token=` never.
   */
  v1ImagesCredentials?: boolean;
  /**
   * `FEED_GO_SHADOW_V1_MODELS_QUERY` (`true` or `1`; default off): mirror a `GET /api/v1/models`
   * request with a text `query` (the search path). Off, such a request is never sampled, as before
   * feed-go answered it.
   */
  v1ModelsQuery?: boolean;
  /**
   * `FEED_GO_SHADOW_CORPUS_ONLY_RATE` (default 0: off; clamped to [0, 1], junk reads 0): the fraction
   * of sampled `/api/v1/models/[id]` and `image.getInfinite` requests carrying an API credential that
   * are posted as corpus-only samples (see `corpusOnly`): an `[id]` one rather than counted
   * `skipped_credential`, an `image.getInfinite` one in place of its shadow sample.
   */
  corpusOnlyRate?: number;
};

type Env = Record<string, string | undefined>;

/**
 * Parse the env. `FEED_GO_SHADOW_URL` is the BASE of feed-go's internal listener (scheme + host +
 * port); the compare path is appended. A value that is not an http(s) URL disables the sampler.
 */
export function readFeedGoShadowConfig(env: Env = process.env): FeedGoShadowConfig {
  let url: string | undefined;
  let v1ImagesUrl: string | undefined;
  let v1ModelsUrl: string | undefined;
  let v1ModelsIdUrl: string | undefined;
  let infiniteUrl: string | undefined;
  let modelGetAllUrl: string | undefined;
  let modelAssociatedUrl: string | undefined;
  let siteSearchUrl: string | undefined;
  let probeUrl: string | undefined;
  let probeInfiniteUrl: string | undefined;
  let probeModelGetAllUrl: string | undefined;
  let probeV1ImagesUrl: string | undefined;
  const base = env.FEED_GO_SHADOW_URL?.trim();
  if (base) {
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        url = new URL(FEED_GO_SHADOW_PATH, parsed).toString();
        v1ImagesUrl = new URL(FEED_GO_SHADOW_V1_IMAGES_PATH, parsed).toString();
        v1ModelsUrl = new URL(FEED_GO_SHADOW_V1_MODELS_PATH, parsed).toString();
        v1ModelsIdUrl = new URL(FEED_GO_SHADOW_V1_MODELS_ID_PATH, parsed).toString();
        infiniteUrl = new URL(FEED_GO_SHADOW_INFINITE_PATH, parsed).toString();
        modelGetAllUrl = new URL(FEED_GO_SHADOW_MODEL_GET_ALL_PATH, parsed).toString();
        modelAssociatedUrl = new URL(FEED_GO_SHADOW_MODEL_ASSOCIATED_PATH, parsed).toString();
        siteSearchUrl = new URL(FEED_GO_SHADOW_SITE_SEARCH_PATH, parsed).toString();
        probeUrl = new URL(FEED_GO_PROBE_PATH, parsed).toString();
        probeInfiniteUrl = new URL(FEED_GO_PROBE_INFINITE_PATH, parsed).toString();
        probeModelGetAllUrl = new URL(FEED_GO_PROBE_MODEL_GET_ALL_PATH, parsed).toString();
        probeV1ImagesUrl = new URL(FEED_GO_PROBE_V1_IMAGES_PATH, parsed).toString();
      }
    } catch {
      url = undefined;
      v1ImagesUrl = undefined;
      v1ModelsUrl = undefined;
      v1ModelsIdUrl = undefined;
      infiniteUrl = undefined;
      modelGetAllUrl = undefined;
      modelAssociatedUrl = undefined;
      siteSearchUrl = undefined;
      probeUrl = undefined;
      probeInfiniteUrl = undefined;
      probeModelGetAllUrl = undefined;
      probeV1ImagesUrl = undefined;
    }
  }
  return {
    url,
    v1ImagesUrl,
    v1ModelsUrl,
    v1ModelsIdUrl,
    infiniteUrl,
    modelGetAllUrl,
    modelAssociatedUrl,
    siteSearchUrl,
    probeUrl,
    probeInfiniteUrl,
    probeModelGetAllUrl,
    probeRate: envNumber(env.FEED_GO_GOFIRST_PROBE_SAMPLE_RATE, 0, 0, 1),
    probeV1ImagesUrl,
    probeV1ImagesRate: envNumber(env.FEED_GO_GOFIRST_PROBE_V1_IMAGES_SAMPLE_RATE, 0, 0, 1),
    v1ModelsCredentials: ['true', '1'].includes(
      (env.FEED_GO_SHADOW_V1_MODELS_CREDENTIALS ?? '').trim().toLowerCase()
    ),
    v1ModelsQuery: ['true', '1'].includes(
      (env.FEED_GO_SHADOW_V1_MODELS_QUERY ?? '').trim().toLowerCase()
    ),
    v1ImagesCredentials: ['true', '1'].includes(
      (env.FEED_GO_SHADOW_V1_IMAGES_CREDENTIALS ?? '').trim().toLowerCase()
    ),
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
  /** The request target as Node received it (`req.url`); read by the REST route only. */
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  query: Partial<Record<string, string | string[]>>;
  /** The parsed JSON body (`POST /api/search/*` only). */
  body?: unknown;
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

/** A raw query string (or a path) decoded pair by pair as URLSearchParams reads it. */
function decodeQuery(raw: string): string {
  return raw
    .split('&')
    .map((pair) => decodePair(pair).text)
    .join('&');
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

/**
 * A raw query string without every pair whose unescaped name or text holds a credential word
 * (feed-go's `stripQuery`), and without every pair whose raw or unescaped text holds one of
 * `secrets` (a key echoed under another name). Order and encoding kept.
 */
function stripCredentialPairs(rawQuery: string, secrets: readonly string[]): string {
  return rawQuery
    .split('&')
    .filter((pair) => {
      if (pair === '') return false;
      const { name, text } = decodePair(pair);
      if (isCredentialName(name) || isCredentialName(text)) return false;
      return !secrets.some((sec) => pair.includes(sec) || text.includes(sec));
    })
    .join('&');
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

/**
 * What a site-search sample mirrors: the search call and the backend's 200 body
 * (`SiteSearchUpstream`), and the answer Node wrote: the backend's bytes on a passthrough (`raw`),
 * else the reshaped body `res.json` stringified.
 */
export type SiteSearchCapture = {
  path: string;
  request: string;
  response: Buffer;
  raw?: Buffer;
  body?: unknown;
};

type Captured = { envelope: unknown } | { data: unknown } | { siteSearch: SiteSearchCapture };

/**
 * The REST routes: their samples carry a path and capture their own JSON body (site-search: its call
 * and the backend's answer too).
 */
type RestEndpoint = Extract<
  FeedGoShadowEndpoint,
  'v1-images' | 'v1-models' | 'v1-models-id' | 'site-search'
>;
const REST_ENDPOINTS: ReadonlySet<FeedGoShadowEndpoint> = new Set<FeedGoShadowEndpoint>([
  'v1-images',
  'v1-models',
  'v1-models-id',
  'site-search',
]);
function isRestEndpoint(endpoint: FeedGoShadowEndpoint): endpoint is RestEndpoint {
  return REST_ENDPOINTS.has(endpoint);
}

/** The endpoints a corpus-only sample is sent for (`corpusOnly`; feed-go's corpusOnlyEndpoints). */
const CORPUS_ONLY_ENDPOINTS: ReadonlySet<FeedGoShadowEndpoint> = new Set<FeedGoShadowEndpoint>([
  'v1-models-id',
  'infinite',
]);

/**
 * The header a credentialed `/api/v1/models/[id]` sample carries in place of its key (feed-go's
 * SampleCredentialHeader): the credential's description (`feed-go-shadow-credential.ts`).
 */
export const FEED_GO_SAMPLE_CREDENTIAL_HEADER = 'x-feed-go-credential';

/** What `[id]` tells `beginRest` about the request's credential. */
export type RestSampleOptions = {
  /** Describes the request's Authorization credential (feed-go-shadow-credential.ts). */
  credential?: () => string | undefined;
};

export type FeedGoShadowSample = {
  endpoint: FeedGoShadowEndpoint;
  /** Whether this sample holds an in-flight slot (a REST sample takes it in `finish`). */
  holdsSlot: boolean;
  /** The tRPC `input`, or the REST query string (without `?`). */
  input: string;
  /** The REST request's path (feed-go builds `metadata.nextPage` from it). */
  path?: string;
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
  /** `rest` when responseHeaders is FEED_GO_COMPARED_REST_RESPONSE_HEADERS (a REST sample). */
  responseHeaderSet?: 'rest';
  /** The effective rate this sample was taken at, set when it is admitted (`effectiveRate`). */
  sampleRate?: number;
  done: boolean;
};

export type FeedGoShadowDeps = {
  config: FeedGoShadowConfig;
  /** The `feed-go-shadow` flag. */
  enabled: () => boolean;
  /** The `feed-go-shadow-v1-images` flag (absent: the REST route is never sampled). */
  enabledV1Images?: () => boolean;
  /** The `feed-go-shadow-v1-models` flag (absent: neither model route is sampled). */
  enabledV1Models?: () => boolean;
  /** The `feed-go-shadow-site-search` flag (absent: `POST /api/search/*` is never sampled). */
  enabledSiteSearch?: () => boolean;
  /** The `feed-go-shadow-infinite` flag (absent: `image.getInfinite` is never sampled). */
  enabledInfinite?: () => boolean;
  /** The `feed-go-shadow-model-getall` flag (absent: `model.getAll` is never sampled). */
  enabledModelGetAll?: () => boolean;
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
  /**
   * Headers a model sample (`v1-models`, `v1-models-id`) carries besides the request's (production:
   * the Training Data statement hash, FEED_GO_TRAINING_DATA_SQL_HEADER). Absent or throwing: none.
   */
  modelSampleHeaders?: () => Record<string, string>;
};

/**
 * The header a model sample carries this build's Training Data rule set in
 * (`trainingDataListingRulesId`: the statement's SHA-256 and the decision's version). feed-go lists
 * Training Data files only when it equals its own, and falls back otherwise (absent included): it
 * never lists by rules other than these. The production wiring is pinned in
 * src/server/__tests__/trpc-feed-go-shadow.test.ts.
 */
export const FEED_GO_TRAINING_DATA_SQL_HEADER = 'x-feed-go-training-data-sql';

/**
 * A site-search sample's POST body, assembled from text: the backend's answer and the call are JSON
 * Node already holds as bytes, so they are spliced in rather than parsed and written again (the
 * answer is about a megabyte). `node` is `{upstream: {path, body}, body}`, the call and the answer,
 * the document feed-go compares its own with; `upstream` is the backend's answer it reshapes.
 */
function siteSearchSampleBody(
  sample: FeedGoShadowSample,
  capture: SiteSearchCapture,
  response: Record<string, unknown>
): string {
  const answer = capture.raw ? capture.raw.toString('utf8') : JSON.stringify(capture.body);
  if (typeof answer !== 'string') throw new Error('site-search: no answer to mirror');
  const extra = JSON.stringify(response);
  return (
    `{"input":${JSON.stringify(sample.input)},"path":${JSON.stringify(sample.path ?? '')}` +
    `,"headers":${JSON.stringify(sample.headers)}` +
    `,"upstream":${capture.response.toString('utf8')}` +
    `,"node":{"upstream":{"path":${JSON.stringify(capture.path)},"body":${capture.request}}` +
    `,"body":${answer}}` +
    (extra === '{}' ? '' : `,${extra.slice(1, -1)}`) +
    '}'
  );
}

/** A sampler instance. The module exports one wired to the env, the flag and the counter. */
export function createFeedGoShadow(deps: FeedGoShadowDeps) {
  const { config, enabled } = deps;
  const enabledV1Images = deps.enabledV1Images ?? (() => false);
  const enabledV1Models = deps.enabledV1Models ?? (() => false);
  const enabledInfinite = deps.enabledInfinite ?? (() => false);
  const enabledModelGetAll = deps.enabledModelGetAll ?? (() => false);
  const enabledModelAssociated = deps.enabledModelAssociated ?? (() => false);
  const enabledSiteSearch = deps.enabledSiteSearch ?? (() => false);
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

  /** The mirrored REST routes: each one's compare URL and flag. */
  const restRoutes: Record<RestEndpoint, { url: string | undefined; enabled: () => boolean }> = {
    'v1-images': { url: config.v1ImagesUrl, enabled: enabledV1Images },
    'v1-models': { url: config.v1ModelsUrl, enabled: enabledV1Models },
    'v1-models-id': { url: config.v1ModelsIdUrl, enabled: enabledV1Models },
    'site-search': { url: config.siteSearchUrl, enabled: enabledSiteSearch },
  };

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
    [FEED_GO_SHADOW_PROCEDURE]: { endpoint: 'as-posts', url: config.url, enabled },
    [FEED_GO_SHADOW_INFINITE_PROCEDURE]: {
      endpoint: 'infinite',
      url: config.infiniteUrl,
      enabled: enabledInfinite,
    },
    [FEED_GO_SHADOW_MODEL_GET_ALL_PROCEDURE]: {
      endpoint: 'model-getall',
      url: config.modelGetAllUrl,
      enabled: enabledModelGetAll,
    },
    [FEED_GO_SHADOW_MODEL_ASSOCIATED_PROCEDURE]: {
      endpoint: 'model-associated',
      url: config.modelAssociatedUrl,
      enabled: enabledModelAssociated,
    },
  };

  /** The compare URL a sample of this endpoint is posted to. */
  function urlOf(endpoint: FeedGoShadowEndpoint) {
    if (isRestEndpoint(endpoint)) return restRoutes[endpoint].url;
    if (endpoint === 'infinite') return config.infiniteUrl;
    if (endpoint === 'model-getall') return config.modelGetAllUrl;
    if (endpoint === 'model-associated') return config.modelAssociatedUrl;
    return config.url;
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
   * share is of checks, not of selections: a REST sample skipped before its check (a non-200, no
   * capture) was not dropped for capacity, and its request's shape is what decided that.
   */
  function effectiveRate(endpoint: FeedGoShadowEndpoint, base: number, ssr = false): number {
    const w = admitWindow(endpoint, ssr);
    const checked = w.checked + w.prevChecked;
    if (checked < SAMPLE_RATE_MIN_OBSERVATIONS) return base;
    return (base * (w.admitted + w.prevAdmitted)) / checked;
  }

  /**
   * `begin` for a REST route: whether this request is sampled. The handler calls it after its cheap
   * rejects (and its bulkhead slot, where it has one), captures its own JSON body (`captureRest`;
   * site-search: `captureSiteSearch`) and calls `finish`, which is where the in-flight slot and the
   * token are taken. The `GET` routes' input is the query string; `POST /api/search/*`'s is the
   * parsed JSON body as JSON.stringify writes it. Never throws.
   */
  function beginRest(
    endpoint: RestEndpoint,
    req: ShadowRequestLike,
    opts: RestSampleOptions = {}
  ): FeedGoShadowSample | undefined {
    try {
      const route = restRoutes[endpoint];
      if (!route.url || config.rate <= 0) return undefined;
      const method = endpoint === 'site-search' ? 'POST' : 'GET';
      if ((req.method ?? '').toUpperCase() !== method) return undefined;
      // feed-go's own replay of a model-route request it served (feed-go-parity-replay.ts), as in
      // `begin`: it compares that answer itself.
      if (isFeedGoParityReplay(req.headers)) return undefined;
      // The list's text search is mirrored only with FEED_GO_SHADOW_V1_MODELS_QUERY. A text query is
      // any value other than the one empty string (the handler's `if (query)`).
      if (endpoint === 'v1-models' && !config.v1ModelsQuery) {
        const q = req.query.query;
        if (q !== undefined && q !== '') return undefined;
      }
      if (!route.enabled()) return undefined;
      if (random() >= config.rate) return undefined;
      // Node's body can echo the credential (`metadata.nextPage` keeps `?token=`): never mirrored,
      // only counted, unless it is `[id]`'s Authorization credential with the credential sampling on,
      // which is described instead (credentialHeaders).
      let described: Record<string, string> | undefined;
      if (hasApiCredential(req)) {
        described = credentialHeaders(endpoint, req, opts);
        if (!described) {
          if (!corpusOnly(endpoint, req)) record('skipped_credential', endpoint);
          return undefined;
        }
      }
      const target = req.url ?? '';
      const q = target.indexOf('?');
      const path = q < 0 ? target : target.slice(0, q);
      const input =
        endpoint === 'site-search' ? JSON.stringify(req.body) : q < 0 ? '' : target.slice(q + 1);
      if (typeof input !== 'string') return undefined;
      const headers = pickShadowHeaders(req);
      if (endpoint === 'v1-models' || endpoint === 'v1-models-id') {
        try {
          Object.assign(headers, deps.modelSampleHeaders?.());
        } catch {
          // Without the hash feed-go falls back on any body with a Training Data file.
        }
      }
      if (described) Object.assign(headers, described);
      return {
        endpoint,
        holdsSlot: false,
        input,
        path: path || undefined,
        headers,
        // The images route can be probed (`probe`): its start time, as a tRPC sample's.
        ...(endpoint === 'v1-images' ? { startedAt: epochNow() } : {}),
        done: false,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * The header describing the request's credential (FEED_GO_SAMPLE_CREDENTIAL_HEADER), or undefined
   * when the request is not mirrored: another route (the list included), that route's credential
   * sampling off (`[id]`: v1ModelsCredentials; the images route: v1ImagesCredentials; each route
   * hands its own description in as `opts.credential`), a `?token=` (the query string itself carries
   * it, and the images body's `nextPage` keeps it), or no description.
   */
  function credentialHeaders(
    endpoint: RestEndpoint,
    req: ShadowRequestLike,
    opts: RestSampleOptions
  ): Record<string, string> | undefined {
    const on =
      (endpoint === 'v1-models-id' && config.v1ModelsCredentials) ||
      (endpoint === 'v1-images' && config.v1ImagesCredentials);
    if (!on || req.query.token !== undefined || !opts.credential) return undefined;
    let credential: string | undefined;
    try {
      credential = opts.credential();
    } catch {
      return undefined;
    }
    if (!credential) return undefined;
    return { [FEED_GO_SAMPLE_CREDENTIAL_HEADER]: credential };
  }

  /**
   * A corpus-only sample (feed-go DESIGN.md §19.6 T4) of a credentialed request, at
   * FEED_GO_SHADOW_CORPUS_ONLY_RATE of the sampled ones, for the two endpoints feed-go's eval capture
   * takes one of (CORPUS_ONLY_ENDPOINTS): `/api/v1/models/[id]`, which `beginRest` would otherwise
   * count `skipped_credential`, and `image.getInfinite`, whose shadow sample `begin` would otherwise
   * send. Posted to the endpoint's compare URL as `{corpusOnly, credential, sampleRate, input, path,
   * headers}` (`[id]`; `input` the query string) or `{corpusOnly, credential, sampleRate, input,
   * headers}` (`image.getInfinite`; `input` the raw tRPC input):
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
   * without it (`[id]`: counts `skipped_credential`; `image.getInfinite`: sends its shadow sample):
   * another route, the rate off or not picked, both credential kinds at once, or a body that would
   * still hold the key (`leaksSecret` on the encoded input, path and headers, the last word; the
   * rest of the body is constants and the rate). feed-go checks again and refuses a sample that still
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
    const rest = isRestEndpoint(endpoint);
    let input: string;
    let path: string | undefined;
    let probe: string[];
    if (rest) {
      input = stripCredentialPairs(rawQuery, secrets);
      path = q < 0 ? target : target.slice(0, q);
      // As encoded, and as the reader decodes the query and the path (escape by escape).
      probe = [JSON.stringify({ input, path, headers }), decodeQuery(input), decodeQuery(path)];
    } else {
      // The tRPC input as the procedure reads it (`req.query.input`, already decoded).
      const raw = req.query.input;
      if (raw !== undefined && typeof raw !== 'string') return false;
      input = raw ?? '';
      probe = [JSON.stringify({ input, headers }), input];
      // As feed-go reads it: a key spelled with JSON escapes is plain text once parsed.
      try {
        probe.push(JSON.stringify(JSON.parse(input)));
      } catch {
        // Not JSON: feed-go stores no input it cannot parse.
      }
    }
    if (probe.some((text) => leaksSecret(text, secrets))) return false;
    const sample: FeedGoShadowSample = {
      endpoint,
      holdsSlot: false,
      input,
      ...(path !== undefined ? { path } : {}),
      headers,
      done: false,
    };
    if (!takeSlot(sample)) return true;
    const body = JSON.stringify({
      corpusOnly: true,
      credential,
      sampleRate: (sample.sampleRate ?? config.rate) * rate,
      input,
      ...(rest ? { path } : {}),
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

  /** `beginRest` for `GET /api/v1/images`. */
  function beginV1Images(
    req: ShadowRequestLike,
    opts: RestSampleOptions = {}
  ): FeedGoShadowSample | undefined {
    return beginRest('v1-images', req, opts);
  }

  /**
   * `beginRest` for `POST /api/search/*`: the handler calls it after its cheap rejects (the rate
   * limit, the profanity refusal). A request carrying an API credential is never mirrored.
   */
  function beginSiteSearch(req: ShadowRequestLike): FeedGoShadowSample | undefined {
    return beginRest('site-search', req);
  }

  /** The site-search handler's capture: references only, encoded later in `send`. Never throws. */
  function captureSiteSearch(sample: FeedGoShadowSample, capture: SiteSearchCapture): void {
    try {
      if (sample.endpoint !== 'site-search' || sample.captured || sample.done) return;
      sample.captured = { siteSearch: capture };
    } catch {
      /* never throw from the handler */
    }
  }

  /**
   * The REST handler's capture: keeps a REFERENCE to the body it is about to `res.json`, encoded
   * later, off the request path. First call wins. Never throws.
   */
  function captureRest(sample: FeedGoShadowSample, body: unknown): void {
    try {
      if (!isRestEndpoint(sample.endpoint) || sample.captured || sample.done) return;
      sample.captured = { envelope: body };
    } catch {
      /* never throw from the handler */
    }
  }

  /**
   * The Go-first probe for a sampled request of a probed endpoint (the three tRPC procedures above,
   * and `GET /api/v1/images` at its own rate): call it at the start of the request, before the
   * handler runs. Starts the POST synchronously (its bytes leave on a later turn of the event
   * loop) and never awaits it; the probe holds its own in-flight slot until the POST settles. At most
   * once per sample. Never throws.
   */
  function probe(sample: FeedGoShadowSample | undefined): void {
    try {
      if (!sample || sample.probed) return;
      // The endpoints feed-go has a probe for: three tRPC procedures and `GET /api/v1/images`, the
      // latter at its own rate (default 0). No other REST sample is probed.
      const url =
        sample.endpoint === 'as-posts'
          ? config.probeUrl
          : sample.endpoint === 'infinite'
          ? config.probeInfiniteUrl
          : sample.endpoint === 'model-getall'
          ? config.probeModelGetAllUrl
          : sample.endpoint === 'v1-images'
          ? config.probeV1ImagesUrl
          : undefined;
      const rate =
        sample.endpoint === 'v1-images' ? config.probeV1ImagesRate ?? 0 : config.probeRate;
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
        ...(sample.path ? { path: sample.path } : {}),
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
      // The tRPC samples (as-posts, infinite, model-getall, model-associated); a REST sample
      // captures its own body.
      if (!sample || isRestEndpoint(sample.endpoint) || sample.captured || sample.done) return;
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
        ...(sample.responseHeaders
          ? {
              responseHeaders: sample.responseHeaders,
              ...(sample.responseHeaderSet ? { responseHeaderSet: sample.responseHeaderSet } : {}),
            }
          : {}),
        ...(sample.sampleRate !== undefined ? { sampleRate: sample.sampleRate } : {}),
      };
      if ('siteSearch' in captured) {
        body = siteSearchSampleBody(sample, captured.siteSearch, response);
      } else {
        const node =
          'envelope' in captured ? captured.envelope : superjson.serialize(captured.data);
        body = JSON.stringify(
          isRestEndpoint(endpoint)
            ? { input: sample.input, path: sample.path, headers: sample.headers, node, ...response }
            : {
                input: sample.input,
                headers: sample.headers,
                node,
                ...response,
                ...(sample.source ? { source: sample.source } : {}),
              }
        );
      }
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
   * await, never throws.
   *
   * A REST route calls this from its `finally`, right after `res.json`, but the response may not be
   * written yet: the endpoint wrappers' `withAxiom` replaces `res.json` with one that flushes the
   * request's logs first and only then calls Next's, and Next's `res.json` is what sets the ETag
   * (api-resolver's `sendData`, its `generateETag` over the body string, even with `generateEtags`
   * off). So when the response has not sent its headers yet, the headers and the status are read
   * when it emits `finish`, which is exactly what went out (a 304 Next answered to `If-None-Match` is
   * then `skipped_status`). The in-flight slot is taken first, so the samples waiting on a response
   * are bounded like the ones in flight; a response that closes without finishing (a client abort),
   * or was already closed when the handler returned, is `skipped_status`. A tRPC sample is read now,
   * as before.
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
      const sent =
        isRestEndpoint(sample.endpoint) && response?.headersSent === false ? response : undefined;
      // Already closed (the client went away while the handler ran): neither event comes again, and
      // nothing complete was sent.
      if (sent?.destroyed === true) {
        complete(sample, 0, sent);
        return;
      }
      const once = typeof sent?.once === 'function' ? sent.once.bind(sent) : undefined;
      if (sent && once) {
        if (!takeSlot(sample)) return;
        let settled = false;
        once('finish', () => {
          if (settled) return;
          settled = true;
          complete(
            sample,
            typeof sent.statusCode === 'number' ? sent.statusCode : statusCode,
            sent
          );
        });
        once('close', () => {
          if (settled) return;
          settled = true;
          complete(sample, 0, sent);
        });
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
        if (isRestEndpoint(sample.endpoint)) {
          sample.responseHeaders = pickShadowResponseHeaders(
            headers,
            FEED_GO_COMPARED_REST_RESPONSE_HEADERS
          );
          sample.responseHeaderSet = 'rest';
        } else {
          sample.responseHeaders = pickShadowResponseHeaders(headers);
        }
      }
      if (!takeSlot(sample)) return;
      schedule(() => send(sample));
    } catch {
      sample.captured = undefined;
      release(sample);
    }
  }

  /**
   * A REST sample is bounded after the handler (it held nothing while it ran): take its in-flight
   * slot and token now, unless it holds one. False (and the sample released) when dropped.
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
    beginRest,
    beginV1Images,
    beginSiteSearch,
    captureSiteSearch,
    sampleSsrPrefetch,
    probe,
    run,
    capture,
    captureRest,
    captureV1Images: captureRest,
    finish,
    inFlight: () => inFlight,
  };
}

export type FeedGoShadow = ReturnType<typeof createFeedGoShadow>;

let instance: FeedGoShadow | undefined;

function getInstance(): FeedGoShadow {
  instance ??= createFeedGoShadow({
    config: readFeedGoShadowConfig(),
    enabled: createCachedFlagGate(readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW)),
    enabledV1Images: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_V1_IMAGES)
    ),
    enabledV1Models: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_V1_MODELS)
    ),
    enabledInfinite: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_INFINITE)
    ),
    enabledModelGetAll: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_MODEL_GET_ALL)
    ),
    enabledModelAssociated: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_MODEL_ASSOCIATED)
    ),
    enabledSiteSearch: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_SHADOW_SITE_SEARCH)
    ),
    enabledProbe: createCachedFlagGate(
      readFliptSwitch(() => FLIPT_FEATURE_FLAGS.FEED_GO_GOFIRST_PROBE)
    ),
    modelSampleHeaders: () => ({
      [FEED_GO_TRAINING_DATA_SQL_HEADER]: trainingDataListingRulesId(),
    }),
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

/**
 * `GET /api/v1/images`: whether this request is sampled (see `beginV1Images`; `opts.credential`
 * describes an Authorization credential: `apiCredentialDescriptor`). Never throws.
 */
export function beginFeedGoShadowV1Images(
  req: ShadowRequestLike,
  opts?: RestSampleOptions
): FeedGoShadowSample | undefined {
  try {
    const owner = getInstance();
    const sample = owner.beginV1Images(req, opts);
    if (sample) owners.set(sample, owner);
    return sample;
  } catch {
    return undefined;
  }
}

/**
 * `GET /api/v1/models` (`kind: 'list'`) or `GET /api/v1/models/[id]` (`kind: 'id'`): whether this
 * request is sampled (see `beginRest`). Never throws.
 */
export function beginFeedGoShadowV1Models(
  req: ShadowRequestLike,
  kind: 'list' | 'id',
  opts?: RestSampleOptions
): FeedGoShadowSample | undefined {
  try {
    const owner = getInstance();
    const sample = owner.beginRest(kind === 'list' ? 'v1-models' : 'v1-models-id', req, opts);
    if (sample) owners.set(sample, owner);
    return sample;
  } catch {
    return undefined;
  }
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

/** `POST /api/search/*`: whether this request is sampled (see `beginSiteSearch`). Never throws. */
export function beginFeedGoShadowSiteSearch(
  req: ShadowRequestLike
): FeedGoShadowSample | undefined {
  try {
    const owner = getInstance();
    const sample = owner.beginSiteSearch(req);
    if (sample) owners.set(sample, owner);
    return sample;
  } catch {
    return undefined;
  }
}

/** `POST /api/search/*`: keep references to the call, the backend's answer and Node's 200 answer. */
export function captureFeedGoShadowSiteSearch(
  sample: FeedGoShadowSample,
  capture: SiteSearchCapture
): void {
  try {
    (owners.get(sample) ?? getInstance()).captureSiteSearch(sample, capture);
  } catch {
    /* never throw from the handler */
  }
}

/** A REST route: keep a reference to the 200 body the handler is about to write. */
export function captureFeedGoShadowRest(sample: FeedGoShadowSample, body: unknown): void {
  try {
    (owners.get(sample) ?? getInstance()).captureRest(sample, body);
  } catch {
    /* never throw from the handler */
  }
}

/** `GET /api/v1/images`: `captureFeedGoShadowRest` under its original name. */
export const captureFeedGoShadowV1Images = captureFeedGoShadowRest;

/** The `/api/v1/images` request shapes, by what feed-go can port (see FEED_GO_V1_SHAPE_CLASSES). */
export type FeedGoV1ShapeInput = {
  ids?: readonly unknown[];
  imageId?: unknown;
  modelId?: unknown;
  modelVersionId?: unknown;
  tags?: readonly unknown[];
  baseModels?: readonly unknown[];
  withMeta?: boolean;
  withTags?: boolean;
};

/**
 * The query keys feed-go's ParseV1 accepts: imagesEndpointSchema's (the keys its generated
 * allow-list, apps/feed-go/internal/inputschema/schemas.json, is projected from and held to by the
 * schema-drift test) plus `token`, the API key. Any other key is `input-unknown-key` there.
 */
const V1_ACCEPTED_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(imagesEndpointSchema.shape),
  'token',
]);

/**
 * The shape class of one `/api/v1/images` request, from its parsed query (null when it did not
 * parse), its raw query (zod strips an unknown key, so only `req.query` shows one) and its final
 * status, in feed-go's own fallback order (ParseV1). Pure and cheap.
 */
export function feedGoV1ShapeClass(
  req: ShadowRequestLike,
  data: FeedGoV1ShapeInput | null,
  statusCode: number
): FeedGoV1ShapeClass {
  try {
    if (statusCode !== 200 || !data) return 'non200';
    if (hasApiCredential(req)) return 'api_key';
    if (data.imageId !== undefined) return 'unported_imageId';
    if (data.tags !== undefined) return 'unported_tags';
    if (data.baseModels !== undefined) return 'unported_baseModels';
    if (Object.keys(req.query).some((k) => !V1_ACCEPTED_KEYS.has(k))) return 'unported_unknownKey';
    if (data.modelId && !data.modelVersionId) return 'unported_modelId_only';
    if (data.withTags) return 'unported_withTags';
    return 'ported';
  } catch {
    return 'non200';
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
