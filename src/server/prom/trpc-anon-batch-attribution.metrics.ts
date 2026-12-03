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
//   - `referer`: the referer reduced to a fixed bucket (REFERER_BUCKETS), never the raw URL;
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

/** The user-agent family of a request. Total: always one of UA_FAMILIES. */
export function uaFamily(_raw: string | string[] | null | undefined): UaFamily {
  throw new Error('not implemented');
}

/**
 * The referer bucket of a request. `ownHosts` are this site's hosts (lower-case `host[:port]`);
 * any other host is `external`. Total: always one of REFERER_BUCKETS.
 */
export function refererBucket(
  _raw: string | string[] | null | undefined,
  _ownHosts: ReadonlySet<string>
): RefererBucket {
  throw new Error('not implemented');
}

/** Whether a tRPC request URL's path names one procedure or a comma-joined list. */
export function procedureCount(_url: string | undefined): ProcedureCount {
  throw new Error('not implemented');
}

/** The number of calls in a batch request's `input` object, bucketed. */
export function inputCallBucket(_url: string | undefined): CallBucket {
  throw new Error('not implemented');
}

/** The reported bundle version against this server's version. */
export function clientBuildBucket(
  _reported: string | string[] | null | undefined,
  _server: string | undefined
): ClientBuildBucket {
  throw new Error('not implemented');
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

/**
 * Record one anonymous batched GET for a feed procedure. Called once per procedure call by the
 * tRPC middleware; counts the REQUEST once, however many feed calls the batch carries. Never throws.
 */
export function recordTrpcAnonBatch(
  _path: string,
  _caller: TrpcCallerClass | undefined,
  _shape: Readonly<TrpcRequestShape> | undefined,
  _req: AnonBatchRequest,
  _ownHosts: ReadonlySet<string>,
  _serverVersion: string | undefined = process.env.version
): void {
  void counter;
  void semver;
  void TOOL_USER_AGENT_PATTERN;
  void TRPC_SHAPE_PATHS;
}
