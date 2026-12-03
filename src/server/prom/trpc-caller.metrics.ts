import client from 'prom-client';
import type { Counter } from 'prom-client';
import {
  PROM_PREFIX,
  instrumentationRegistry,
  registerInstrumentationMetric,
} from '@civitai/telemetry/client';
import { presentedCredential, type PresentedCredential } from '~/server/utils/presented-credential';

// tRPC caller class: who spends procedure time, by path.
//
// Two counters, recorded once per procedure call with the same `path` value as the duration
// histogram (`civitai_app_trpc_procedure_duration_seconds`), so they join on `path` where
// TRPC_PROCEDURE_METRICS is also on (the histogram has its own switch):
//   - `civitai_app_trpc_caller_seconds_total{path,caller,method,batch,credential}`: wall-clock
//     seconds those calls took;
//   - `civitai_app_trpc_caller_calls_total{path,caller,method,batch,credential}`: how many calls,
//     exactly, so a caller class's share of a procedure's calls needs no assumption about its mean
//     duration.
// No buckets: the histogram carries the latency shape; these split time and calls by caller
// class and, for the feed procedures only, by request shape.
//
// REQUEST SHAPE (`method`, `batch`, `credential`): set only for the procedures in
// TRPC_SHAPE_PATHS, and only for an HTTP call (not `internal`). Everywhere else all three are
// TRPC_SHAPE_PLACEHOLDER (`-`), so the label set is the same on every series. `method` is GET, POST
// or other; `batch` is 1 when the request URL has a `batch` query key, else 0; `credential` is
// what the request PRESENTED (authorization, query_token, session_cookie or none), from the same
// classifier as `civitai_app_api_route_requests_total` (`presentedCredential`).

// CARDINALITY: `caller` takes exactly the five values in TRPC_CALLER_CLASSES, never anything
// derived from the request. A user agent is matched against a fixed token list and only the
// resulting class is a label. `path` is the procedure name, the same bounded set as the histogram.
// The shape labels are fixed sets too (3 x 2 x 4), and only multiply the TRPC_SHAPE_PATHS rows: at
// most 3 paths x 4 HTTP caller classes x 24 shapes = 288 series per counter for those paths, where
// labelling every procedure would multiply the whole family by up to 24.
//
// SPOOFABLE: `anon_browser` vs `anon_tool_ua` comes from the user agent, which the caller chooses.
// A tool that sends a browser user agent counts as `anon_browser`, so `anon_tool_ua` is a lower
// bound on scripted anonymous traffic, never an identification of bots. `session`, `api_key` and
// `internal` come from the resolved credential and the server-side context, not from a header.
//
// HOT PATH: one anchored regex test on the user agent (anonymous callers only) and one number
// addition per call. A prom-client `inc` hashes and validates labels on every call, so seconds
// accumulate in plain per-series cells and are folded into the counter by its own `collect`, which
// prom-client runs on every scrape. A call outside TRPC_SHAPE_PATHS allocates nothing after the
// first one for its pair; a feed-procedure call builds one small shape object and one key string.

export const TRPC_CALLER_SECONDS_METRIC = PROM_PREFIX + 'trpc_caller_seconds_total';
export const TRPC_CALLER_CALLS_METRIC = PROM_PREFIX + 'trpc_caller_calls_total';

/** The one switch for this metric, read once at load. The tRPC middleware reads it from here. */
export const TRPC_CALLER_METRICS_ENABLED = process.env.TRPC_CALLER_METRICS === 'true';

export const TRPC_CALLER_CLASSES = [
  'session',
  'api_key',
  'anon_browser',
  'anon_tool_ua',
  'internal',
] as const;
export type TrpcCallerClass = (typeof TRPC_CALLER_CLASSES)[number];

/**
 * User-agent prefixes of HTTP libraries and command-line tools. Matched case-insensitively at the
 * START of the user agent and up to a word boundary, so `python` covers `python-requests/2.31`,
 * `Python-urllib/3.11` and `Python/3.11 aiohttp/3.9`, and a browser user agent that merely
 * contains one of these words later on (`Mozilla/5.0 ... curl`) stays a browser.
 */
export const TOOL_USER_AGENT_PREFIXES = [
  'python',
  'aiohttp',
  'httpx',
  'scrapy',
  'curl',
  'wget',
  'httpie',
  'go-http-client',
  'axios',
  'node-fetch',
  'node',
  'undici',
  'got',
  'deno',
  'bun',
  'okhttp',
  'java',
  'apache-httpclient',
  'libwww-perl',
  'lwp',
  'ruby',
  'faraday',
  'php',
  'guzzlehttp',
  'dart',
  'reqwest',
  'postmanruntime',
  'insomnia',
] as const;

export const TOOL_USER_AGENT_PATTERN = new RegExp(
  `^(?:${TOOL_USER_AGENT_PREFIXES.map((p) => p.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')).join(
    '|'
  )})\\b`,
  'i'
);

/** The tRPC context fields the classifier reads. All optional: a server-side caller sets fewer. */
export type TrpcCallerInput = {
  /**
   * `null` on server-side prefetch contexts (`createServerSideHelpers`) and on contexts built by
   * hand with `cache: null` (`api/v1/blocks/tip.ts`); both count as `internal`, see below.
   */
  cache?: unknown;
  apiKeyId?: number | null;
  subject?: unknown;
  user?: unknown;
  bannedUser?: unknown;
  userAgent?: string | string[] | null;
};

/**
 * The caller class of one tRPC procedure call. Pure, total, and always one of TRPC_CALLER_CLASSES.
 *
 * Order matters:
 *  1. `internal`: any context with `cache: null`. The server-side helpers build theirs that way
 *     for a server render, and so does the hand-built context in `api/v1/blocks/tip.ts`, so that
 *     API route's calls also count as `internal`. The HTTP tRPC route always sets a cache object
 *     (`edgeCacheIt` relies on the same signal).
 *  2. `api_key`: a bearer API key or OAuth token. Checked BEFORE the session, because token auth
 *     also resolves a user.
 *  3. `session`: a signed-in user (a banned account included: it is still signed in).
 *  4. Anonymous: `anon_tool_ua` for a missing or blank user agent or one starting with a known
 *     tool/library token, otherwise `anon_browser`.
 */
export function classifyTrpcCaller(input: TrpcCallerInput): TrpcCallerClass {
  if (input.cache === null) return 'internal';
  if (input.apiKeyId != null || input.subject != null) return 'api_key';
  if (input.user || input.bannedUser) return 'session';
  const raw = input.userAgent;
  const ua = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined;
  if (typeof ua !== 'string') return 'anon_tool_ua';
  const trimmed = ua.trimStart();
  if (trimmed.length === 0 || TOOL_USER_AGENT_PATTERN.test(trimmed)) return 'anon_tool_ua';
  return 'anon_browser';
}

/** The procedures whose calls carry the request-shape labels: the feed procedures. */
export const TRPC_SHAPE_PATHS: ReadonlySet<string> = new Set([
  'model.getAll',
  'image.getInfinite',
  'image.getImagesAsPostsInfinite',
]);

/** The value of every shape label on a call that is not shape-labelled. */
export const TRPC_SHAPE_PLACEHOLDER = '-';

export type TrpcRequestShape = {
  method: 'GET' | 'POST' | 'other' | typeof TRPC_SHAPE_PLACEHOLDER;
  batch: '0' | '1' | typeof TRPC_SHAPE_PLACEHOLDER;
  credential: PresentedCredential | typeof TRPC_SHAPE_PLACEHOLDER;
};

/** The shape of a call that is not shape-labelled. Shared, so such a call allocates nothing. */
export const NO_TRPC_SHAPE: Readonly<TrpcRequestShape> = Object.freeze({
  method: TRPC_SHAPE_PLACEHOLDER,
  batch: TRPC_SHAPE_PLACEHOLDER,
  credential: TRPC_SHAPE_PLACEHOLDER,
});

/** The request fields the shape reads. */
export type TrpcShapeRequest =
  | {
      method?: string;
      url?: string;
      headers?: Record<string, string | string[] | undefined>;
    }
  | null
  | undefined;

function hasBatchKey(url: string | undefined): boolean {
  if (typeof url !== 'string') return false;
  const q = url.indexOf('?');
  if (q === -1 || url.indexOf('batch', q) === -1) return false;
  return new URLSearchParams(url.slice(q + 1)).has('batch');
}

/**
 * The request shape of one call: real values for an HTTP call (any caller but `internal`) to a
 * procedure in TRPC_SHAPE_PATHS, NO_TRPC_SHAPE otherwise. Never throws: a request it cannot read
 * also gets NO_TRPC_SHAPE.
 */
export function trpcRequestShape(
  path: string,
  caller: TrpcCallerClass,
  req: TrpcShapeRequest
): Readonly<TrpcRequestShape> {
  if (caller === 'internal' || !TRPC_SHAPE_PATHS.has(path) || !req) return NO_TRPC_SHAPE;
  try {
    const m = req.method;
    return {
      method: m === 'GET' || m === 'POST' ? m : 'other',
      batch: hasBatchKey(req.url) ? '1' : '0',
      credential: presentedCredential(req.headers, req.url),
    };
  } catch {
    return NO_TRPC_SHAPE;
  }
}

type LabelName = 'path' | 'caller' | 'method' | 'batch' | 'credential';
type CallerLabels = { path: string; caller: TrpcCallerClass } & TrpcRequestShape;

/** Seconds and calls recorded since the last scrape, for one label set. Each counter's
 * `collect` drains only its own field, so the two scrape independently. */
type Cell = { labels: CallerLabels; seconds: number; calls: number };

/** path -> (caller, or caller + shape for a shape-labelled call) -> cell. */
type Pending = Map<string, Map<string, Cell>>;

declare global {
  // eslint-disable-next-line no-var
  var __civitaiTrpcCallerPendingByShape: Pending | undefined;
}

// Pending seconds, keyed path -> caller (+ shape); bounded by the series the counters hold.
// Pinned on globalThis for the same reason as `instrumentationRegistry`: the counter is created
// once per process, so its `collect` must drain the map every webpack graph (and every HMR
// re-evaluation) of this module records into, not only the one that created them.
const pending: Pending = (globalThis.__civitaiTrpcCallerPendingByShape ??= new Map());

function drainSeconds(this: Counter<LabelName>) {
  for (const byKey of pending.values()) {
    for (const cell of byKey.values()) {
      if (cell.seconds > 0) {
        this.inc(cell.labels, cell.seconds);
        cell.seconds = 0;
      }
    }
  }
}

function drainCalls(this: Counter<LabelName>) {
  for (const byKey of pending.values()) {
    for (const cell of byKey.values()) {
      if (cell.calls > 0) {
        this.inc(cell.labels, cell.calls);
        cell.calls = 0;
      }
    }
  }
}

function registerCounter() {
  registerInstrumentationMetric(
    TRPC_CALLER_SECONDS_METRIC,
    () =>
      new client.Counter({
        name: TRPC_CALLER_SECONDS_METRIC,
        help: 'Wall-clock seconds spent in tRPC procedures (full chain + resolver) by procedure path and caller class. Where TRPC_PROCEDURE_METRICS is also on, divide by civitai_app_trpc_procedure_duration_seconds_count for a path to get its mean per call. method, batch and credential (the request shape) are set for the feed procedures only, and are - elsewhere.',
        labelNames: ['path', 'caller', 'method', 'batch', 'credential'] as const,
        registers: [instrumentationRegistry],
        collect: drainSeconds,
      })
  );
  registerInstrumentationMetric(
    TRPC_CALLER_CALLS_METRIC,
    () =>
      new client.Counter({
        name: TRPC_CALLER_CALLS_METRIC,
        help: 'tRPC procedure calls by procedure path and caller class (session, api_key, anon_browser, anon_tool_ua, internal), one per call whatever its outcome. For the feed procedures only, also by request shape: method (GET, POST, other), batch (1 when the URL has a batch query key, else 0) and the credential the request presented (authorization, query_token, session_cookie, none); - elsewhere. Pairs with civitai_app_trpc_caller_seconds_total on the same labels.',
        labelNames: ['path', 'caller', 'method', 'batch', 'credential'] as const,
        registers: [instrumentationRegistry],
        collect: drainCalls,
      })
  );
}

// Registered at import, and only when switched on, so the family exists on the first scrape.
if (TRPC_CALLER_METRICS_ENABLED) {
  try {
    registerCounter();
  } catch {
    // A registration failure must not break the module that imports this one.
  }
}

/**
 * One call: +1 call and +`seconds` for (path, caller, shape), exported on the next scrape. `shape`
 * defaults to NO_TRPC_SHAPE. Never throws.
 */
export function recordTrpcCaller(
  path: string,
  caller: TrpcCallerClass,
  seconds: number,
  shape: Readonly<TrpcRequestShape> = NO_TRPC_SHAPE
) {
  try {
    let byKey = pending.get(path);
    if (!byKey) {
      byKey = new Map();
      pending.set(path, byKey);
    }
    const key =
      shape === NO_TRPC_SHAPE
        ? caller
        : `${caller} ${shape.method} ${shape.batch} ${shape.credential}`;
    let cell = byKey.get(key);
    if (!cell) {
      cell = {
        labels: {
          path,
          caller,
          method: shape.method,
          batch: shape.batch,
          credential: shape.credential,
        },
        seconds: 0,
        calls: 0,
      };
      byKey.set(key, cell);
    }
    cell.calls += 1;
    // A counter rejects a negative or non-finite increment; such a duration is dropped.
    if (seconds > 0 && seconds !== Infinity) cell.seconds += seconds;
  } catch {
    // Losing one increment is fine.
  }
}

/** `classifyTrpcCaller` that never throws: a context it cannot read counts as `anon_tool_ua`. */
export function safeClassifyTrpcCaller(input: TrpcCallerInput): TrpcCallerClass {
  try {
    return classifyTrpcCaller(input);
  } catch {
    return 'anon_tool_ua';
  }
}
