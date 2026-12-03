import client from 'prom-client';
import type { Counter } from 'prom-client';
import semver from 'semver';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';
import {
  TOOL_USER_AGENT_PATTERN,
  TRPC_CALLER_METRICS_ENABLED,
  TRPC_SHAPE_PATHS,
  type TrpcCallerClass,
  type TrpcRequestShape,
} from '~/server/prom/trpc-caller.metrics';

// TEMPORARY attribution for signed-out, batched GETs of the feed procedures.
//
// WHY THIS EXISTS: a steady trickle of signed-out `?batch=1` GETs for `image.getInfinite` still
// reaches this app, although the current web client never batches that procedure (it is in
// NEVER_BATCH_PROCEDURES) and never batches for a signed-out user. The suspect is stale cached
// bundles, but nothing says who sends them or whether each request carries one call or several.
// The answer decides the follow-up: a single-call batch can be served by the feed service, which
// already accepts the one-call batch envelope; a multi-procedure batch has to stay here.
//
// This counter answers that question and nothing else. Delete it (and its call in
// `src/server/trpc.ts`) once the question is answered.
//
// WHAT IT RECORDS: one increment per HTTP REQUEST (not per procedure call), for a request that is
// a GET, has a `batch` query key, carries an anonymous caller (`anon_browser` or `anon_tool_ua`)
// and calls at least one procedure in TRPC_SHAPE_PATHS. Labels:
//   - `path`: the feed procedure that triggered the record (TRPC_SHAPE_PATHS, 3 values);
//   - `procedures`: `single` when the URL path names one procedure, `multi` for a comma-joined list
//     (`unknown` when there is no URL to read);
//   - `calls`: the number of calls in the batch `input` object, bucketed (1, 2-5, 6+, none);
//   - `ua_family`: the user agent reduced to a fixed family (UA_FAMILIES), never the raw string;
//   - `referer`: the referer reduced to a fixed bucket (REFERER_BUCKETS), never the raw URL; a
//     referer is same-site when its host is the host the request was addressed to;
//   - `client_build`: the bundle version the client reported (`x-client-version`) against this
//     server's own version: current, older, other (newer or unparseable), none (not sent).
//
// CARDINALITY: every label is a fixed set; nothing user-identifying, no IP, no raw header.
// The product is bounded (3 x 3 x 4 x 9 x 9 x 4) and in practice sparse: only combinations that
// actually arrive create a series.
//
// SWITCH: the existing TRPC_CALLER_METRICS flag. Off, nothing registers and nothing records.

export const TRPC_ANON_BATCH_METRIC = PROM_PREFIX + 'trpc_anon_batch_requests_total';

export const UA_FAMILIES = [
  'chrome',
  'firefox',
  'safari',
  'edge',
  'headless',
  'bot',
  'script',
  'empty',
  'other',
] as const;
export type UaFamily = (typeof UA_FAMILIES)[number];

export const REFERER_BUCKETS = [
  'root',
  'images',
  'models',
  'user',
  'posts',
  'other',
  'external',
  'invalid',
  'none',
] as const;
export type RefererBucket = (typeof REFERER_BUCKETS)[number];

export type ProcedureCount = 'single' | 'multi' | 'unknown';
export type CallBucket = '1' | '2-5' | '6+' | 'none';
export type ClientBuildBucket = 'current' | 'older' | 'other' | 'none';

const HEADLESS_UA = /headless/i;
// Word-bounded on the right so a device model such as `CUBOT_X30` stays a browser.
const BOT_UA = /(?:bot|crawler|spider|slurp)\b/i;
const EDGE_UA = /\bEdg(?:e|A|iOS)?\//;
// Chromium browsers that are neither Chrome nor Edge, checked before Chrome so they read `other`.
const OTHER_CHROMIUM_UA = /\b(?:OPR|Opera|YaBrowser|Vivaldi)\//;
const FIREFOX_UA = /\b(?:Firefox|FxiOS)\//;
const CHROME_UA = /\b(?:Chrome|CriOS|Chromium)\//;
const SAFARI_UA = /\bSafari\//;

/** The first value of a header that may have been repeated. */
function firstValue(raw: string | string[] | null | undefined): string | undefined {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v : undefined;
}

/**
 * The user-agent family of a request. Total: always one of UA_FAMILIES.
 *
 * Order matters: script clients (the same prefix list the caller classifier uses) and crawlers
 * first, then Edge and the other Chromium browsers before Chrome (their user agents also carry
 * `Chrome/`), then Firefox and Chrome before Safari (most mobile user agents carry `Safari/`).
 */
export function uaFamily(raw: string | string[] | null | undefined): UaFamily {
  const ua = firstValue(raw)?.trimStart();
  if (!ua) return 'empty';
  if (TOOL_USER_AGENT_PATTERN.test(ua)) return 'script';
  if (HEADLESS_UA.test(ua)) return 'headless';
  if (BOT_UA.test(ua)) return 'bot';
  if (EDGE_UA.test(ua)) return 'edge';
  if (OTHER_CHROMIUM_UA.test(ua)) return 'other';
  if (FIREFOX_UA.test(ua)) return 'firefox';
  if (CHROME_UA.test(ua)) return 'chrome';
  if (SAFARI_UA.test(ua)) return 'safari';
  return 'other';
}

/**
 * The hosts a request was addressed to (`host` and the first `x-forwarded-host`), lower-cased: a
 * referer on one of these is same-site. Read from the request rather than the configured origin
 * list so this module needs no server config. A page on another of the site's own domains
 * therefore reads as `external`.
 */
export function requestHosts(
  headers: Record<string, string | string[] | undefined> | null | undefined
): ReadonlySet<string> {
  const hosts = new Set<string>();
  const host = firstValue(headers?.host);
  if (host) hosts.add(host.trim().toLowerCase());
  const forwarded = firstValue(headers?.['x-forwarded-host'])?.split(',')[0]?.trim();
  if (forwarded) hosts.add(forwarded.toLowerCase());
  return hosts;
}

/** `pathname` is `prefix` itself or lies under it (`/images`, `/images/1`, never `/imagesx`). */
function underPath(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

/**
 * The referer bucket of a request. `ownHosts` are this site's hosts (lower-case `host[:port]`);
 * any other host is `external`. Total: always one of REFERER_BUCKETS.
 */
export function refererBucket(
  raw: string | string[] | null | undefined,
  ownHosts: ReadonlySet<string>
): RefererBucket {
  const value = firstValue(raw);
  if (!value) return 'none';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'invalid';
  }
  if (!ownHosts.has(url.host.toLowerCase())) return 'external';
  const p = url.pathname;
  if (p === '/' || p === '') return 'root';
  if (underPath(p, '/images')) return 'images';
  if (underPath(p, '/models')) return 'models';
  if (p.startsWith('/user/')) return 'user';
  if (underPath(p, '/posts')) return 'posts';
  return 'other';
}

/** Whether a tRPC request URL's path names one procedure or a comma-joined list. */
export function procedureCount(url: string | undefined): ProcedureCount {
  if (typeof url !== 'string' || url.length === 0) return 'unknown';
  const q = url.indexOf('?');
  const pathPart = q === -1 ? url : url.slice(0, q);
  const last = pathPart.slice(pathPart.lastIndexOf('/') + 1);
  return last.includes(',') || /%2c/i.test(last) ? 'multi' : 'single';
}

/** The number of calls in a batch request's `input` object, bucketed. */
export function inputCallBucket(url: string | undefined): CallBucket {
  if (typeof url !== 'string') return 'none';
  const q = url.indexOf('?');
  if (q === -1) return 'none';
  const input = new URLSearchParams(url.slice(q + 1)).get('input');
  if (!input) return 'none';
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return 'none';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'none';
  const n = Object.keys(parsed).length;
  if (n === 0) return 'none';
  if (n === 1) return '1';
  return n <= 5 ? '2-5' : '6+';
}

/** Longer than any real version string; a longer header is not parsed. */
const MAX_VERSION_LENGTH = 64;

function validVersion(v: string | undefined): string | null {
  if (typeof v !== 'string' || v.length > MAX_VERSION_LENGTH) return null;
  return semver.valid(v);
}

/**
 * The reported bundle version (`x-client-version`, sent by the web client) against this server's
 * version: `current` when equal, `older` when lower, `none` when not sent, `other` for anything
 * else (newer, unparseable, a repeated header, or no server version to compare with).
 */
export function clientBuildBucket(
  reported: string | string[] | null | undefined,
  server: string | undefined
): ClientBuildBucket {
  if (Array.isArray(reported)) return 'other';
  if (!reported) return 'none';
  const r = validVersion(reported);
  const s = validVersion(server);
  if (!r || !s) return 'other';
  if (semver.eq(r, s)) return 'current';
  return semver.lt(r, s) ? 'older' : 'other';
}

type LabelName = 'path' | 'procedures' | 'calls' | 'ua_family' | 'referer' | 'client_build';

/** The request fields the attribution reads. */
export type AnonBatchRequest =
  | {
      url?: string;
      headers?: Record<string, string | string[] | undefined>;
    }
  | null
  | undefined;

function registerCounter(): Counter<LabelName> {
  return registerInstrumentationMetric(
    TRPC_ANON_BATCH_METRIC,
    () =>
      new client.Counter({
        name: TRPC_ANON_BATCH_METRIC,
        help: 'TEMPORARY. Signed-out batched GET requests (anon_browser or anon_tool_ua, URL has a batch key) that call a feed procedure, one per HTTP request. procedures: single or multi (comma-joined path); calls: batch input call count (1, 2-5, 6+, none); ua_family, referer and client_build are fixed buckets, never raw values.',
        labelNames: [
          'path',
          'procedures',
          'calls',
          'ua_family',
          'referer',
          'client_build',
        ] as const,
        registers: [instrumentationRegistry],
      })
  );
}

let counter: Counter<LabelName> | undefined;
if (TRPC_CALLER_METRICS_ENABLED) {
  try {
    counter = registerCounter();
  } catch {
    // A registration failure must not break the module that imports this one.
  }
}

// Requests already counted. The tRPC middleware runs once per procedure call and every call of a
// batch shares the request object, so this is what makes the count one per HTTP request.
const counted = new WeakSet<object>();

/**
 * Record one anonymous batched GET for a feed procedure. Called once per procedure call by the
 * tRPC middleware; counts the REQUEST once, however many feed calls the batch carries (the `path`
 * label is the first feed procedure seen). Never throws.
 */
export function recordTrpcAnonBatch(
  path: string,
  caller: TrpcCallerClass | undefined,
  shape: Readonly<TrpcRequestShape> | undefined,
  req: AnonBatchRequest,
  ownHosts: ReadonlySet<string>,
  serverVersion: string | undefined = process.env.version
): void {
  if (!counter || !req || !shape) return;
  if (caller !== 'anon_browser' && caller !== 'anon_tool_ua') return;
  if (shape.method !== 'GET' || shape.batch !== '1') return;
  if (!TRPC_SHAPE_PATHS.has(path)) return;
  try {
    if (counted.has(req)) return;
    counted.add(req);
    const headers = req.headers;
    counter.inc({
      path,
      procedures: procedureCount(req.url),
      calls: inputCallBucket(req.url),
      ua_family: uaFamily(headers?.['user-agent']),
      referer: refererBucket(headers?.referer, ownHosts),
      client_build: clientBuildBucket(headers?.['x-client-version'], serverVersion),
    });
  } catch {
    // Losing one increment is fine.
  }
}
