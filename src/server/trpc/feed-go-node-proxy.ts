import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import type * as NodeProxyMetrics from '~/server/prom/feed-go-node-proxy.metrics';
import type { ForwardedRequestLike } from '~/server/trpc/feed-go-forwarded-headers';
import { hasApiCredential, pickShadowHeaders } from '~/server/trpc/feed-go-forwarded-headers';
import {
  FEED_GO_HANDBACK_REASON_HEADER,
  FEED_GO_SERVED_BY_HEADER,
} from '~/server/trpc/feed-go-ssr-prefetch';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { envNumber } from '~/server/utils/shadow-sampler';

/**
 * The Node app's client of feed-go's node-proxy endpoints (apps/feed-go DESIGN.md §20): what a
 * route's thin handler calls once its Node implementation is deleted. NOTHING calls it yet; each
 * route's deletion PR wires its own handler to it.
 *
 * 🔴 Why not feed-go's public route: feed-go hands a request it does not answer back to this app
 * (its `FEED_GO_*_FALLBACK_URL` upstream). A thin handler that forwarded such a request to the public
 * route again would send it back and forth forever. The node-proxy endpoints never proxy: each answers,
 * or says it does not (a 204 with the reason), so a request makes one round trip.
 *
 * - **Request**: `POST <FEED_GO_SHADOW_URL>/internal/node-proxy/<route>` with the shadow sample's body
 *   (`{ input, path?, headers }`): the raw tRPC input, or the REST query string (a site search's JSON
 *   body), the REST path, and the headers `pickShadowHeaders` picks (one list with the shadow sampler
 *   and the SSR prefetch: the session cookies only, host, region, the verified-crawler header the app
 *   decided, an API credential's presence, never the credential).
 * - **tRPC** (`callFeedGoNodeProxyTrpc`): a served answer (200, `x-feed-go-served: go`) is the
 *   procedure's superjson envelope, returned decoded. Anything else (a hand-back, the env unset, a
 *   timeout, a feed-go without the endpoint, any other status, an answer that does not decode) throws
 *   a `TRPCError` `SERVICE_UNAVAILABLE` (503). 🔴 Never `NOT_FOUND`: a 404 from a feed-go release
 *   without the endpoint is not the route's answer.
 * - **REST** (`serveFeedGoNodeProxyRest`): a served answer carries the route's own status
 *   (`x-feed-go-answer-status`: a 200, `[id]`'s 404, a 4xx fixed answer) and the names of its own
 *   headers (`x-feed-go-answer-headers`); those are written, and the body. Anything else is a 503
 *   with a JSON error body, `no-store` and `Retry-After`: this helper never writes a 404 of its own.
 *
 * **Timeouts**: the call is bounded by feed-go's own budget for the route plus 1 s (feed-go answers
 * its `deadline` hand-back at its budget, so the app never gives up on an answer feed-go would still
 * give): 7 s for the routes on its request budget, 91 s for the four that may run under its
 * Node-timeout parity budget (90 s, `FEED_GO_NODE_TIMEOUT_PARITY` / `FEED_GO_V1_NODE_TIMEOUT_PARITY`).
 * `FEED_GO_NODE_PROXY_TIMEOUT_MS` replaces every route's (1 ms to 120 s). The shared fetch-timeout
 * off-switch drops the bound (feed-go's budget then ends the call).
 *
 * **API credentials**: never forwarded (feed-go reads only the presence, and hands an API-key caller
 * back `bearer-token`, except where a description is read: see `credential` on the REST helper). A
 * `?token=` request is not sent at all (the query string IS the credential): a 503.
 *
 * Counted on `civitai_app_feed_go_node_proxy_total` and `civitai_app_feed_go_node_proxy_call_seconds`
 * (by route and outcome; a hand-back's reason too); the metrics module is loaded lazily.
 *
 * 🔴 The forwarded session cookie is a bearer credential: `FEED_GO_SHADOW_URL` must be feed-go's
 * in-cluster internal listener, never a public hostname.
 */

type NodeProxyOutcome = NodeProxyMetrics.FeedGoNodeProxyOutcome;

export const FEED_GO_NODE_PROXY_PREFIX = '/internal/node-proxy';
/** A served REST answer's own status. */
export const FEED_GO_ANSWER_STATUS_HEADER = 'x-feed-go-answer-status';
/** The names of a served REST answer's own headers (`, `-separated). */
export const FEED_GO_ANSWER_HEADERS_HEADER = 'x-feed-go-answer-headers';
/** A REST request's credential description, read by feed-go on `[id]` and the images route. */
export const FEED_GO_NODE_PROXY_CREDENTIAL_HEADER = 'x-feed-go-credential';

/** feed-go's request budget (6 s) plus 1 s for the round trip. */
export const NODE_PROXY_REQUEST_BUDGET_TIMEOUT_MS = 7_000;
/** feed-go's Node-timeout parity budget (90 s) plus 1 s for the round trip. */
export const NODE_PROXY_PARITY_BUDGET_TIMEOUT_MS = 91_000;
export const NODE_PROXY_MAX_TIMEOUT_MS = 120_000;

export const FEED_GO_NODE_PROXY_TRPC_ROUTES = {
  'image.getImagesAsPostsInfinite': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/image.getImagesAsPostsInfinite`,
    defaultTimeoutMs: NODE_PROXY_REQUEST_BUDGET_TIMEOUT_MS,
  },
  'model.getAll': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/model.getAll`,
    defaultTimeoutMs: NODE_PROXY_PARITY_BUDGET_TIMEOUT_MS,
  },
  'image.getInfinite': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/image.getInfinite`,
    defaultTimeoutMs: NODE_PROXY_PARITY_BUDGET_TIMEOUT_MS,
  },
} as const;
export type FeedGoNodeProxyProcedure = keyof typeof FEED_GO_NODE_PROXY_TRPC_ROUTES;

export const FEED_GO_NODE_PROXY_REST_ROUTES = {
  'v1-images': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/api/v1/images`,
    defaultTimeoutMs: NODE_PROXY_PARITY_BUDGET_TIMEOUT_MS,
  },
  'v1-models': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/api/v1/models`,
    defaultTimeoutMs: NODE_PROXY_PARITY_BUDGET_TIMEOUT_MS,
  },
  'v1-models-id': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/api/v1/models/id`,
    defaultTimeoutMs: NODE_PROXY_REQUEST_BUDGET_TIMEOUT_MS,
  },
  'site-search': {
    path: `${FEED_GO_NODE_PROXY_PREFIX}/api/search`,
    defaultTimeoutMs: NODE_PROXY_REQUEST_BUDGET_TIMEOUT_MS,
  },
} as const;
export type FeedGoNodeProxyRestRoute = keyof typeof FEED_GO_NODE_PROXY_REST_ROUTES;

export type FeedGoNodeProxyRoute = FeedGoNodeProxyProcedure | FeedGoNodeProxyRestRoute;

/** The REST routes feed-go reads a credential description on (DESIGN.md §20, API credentials). */
const DESCRIBED_CREDENTIAL_ROUTES: ReadonlySet<FeedGoNodeProxyRestRoute> = new Set([
  'v1-images',
  'v1-models-id',
]);

export type FeedGoNodeProxyConfig = {
  /** feed-go's internal listener (FEED_GO_SHADOW_URL), or undefined: every call is unavailable. */
  base: URL | undefined;
  /** FEED_GO_NODE_PROXY_TIMEOUT_MS: every route's timeout, in place of its default. */
  timeoutMs: number | undefined;
};

type Env = Record<string, string | undefined>;

/** Parse the env. A `FEED_GO_SHADOW_URL` that is not an http(s) URL is unset. */
export function readFeedGoNodeProxyConfig(env: Env = process.env): FeedGoNodeProxyConfig {
  let base: URL | undefined;
  const raw = env.FEED_GO_SHADOW_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') base = parsed;
    } catch {
      base = undefined;
    }
  }
  const override = env.FEED_GO_NODE_PROXY_TIMEOUT_MS?.trim();
  return {
    base,
    timeoutMs: override
      ? Math.round(
          envNumber(override, NODE_PROXY_REQUEST_BUDGET_TIMEOUT_MS, 1, NODE_PROXY_MAX_TIMEOUT_MS)
        )
      : undefined,
  };
}

/** The timeout of one call to a route's endpoint. */
export function nodeProxyTimeoutMs(config: FeedGoNodeProxyConfig, route: FeedGoNodeProxyRoute) {
  if (config.timeoutMs !== undefined) return config.timeoutMs;
  return route in FEED_GO_NODE_PROXY_TRPC_ROUTES
    ? FEED_GO_NODE_PROXY_TRPC_ROUTES[route as FeedGoNodeProxyProcedure].defaultTimeoutMs
    : FEED_GO_NODE_PROXY_REST_ROUTES[route as FeedGoNodeProxyRestRoute].defaultTimeoutMs;
}

/** What a REST route's handler receives (a NextApiRequest is one). */
export type NodeProxyRestRequest = ForwardedRequestLike & {
  /** The request target as received: path and query string. */
  url?: string;
  /** The parsed body (site search: the JSON body Next parsed). */
  body?: unknown;
};

/** What a REST route's handler answers through (a NextApiResponse is one). */
export type NodeProxyRestResponse = {
  status(code: number): NodeProxyRestResponse;
  setHeader(name: string, value: string): unknown;
  send(body: Buffer): unknown;
  json(body: unknown): unknown;
};

/** The 503 body a REST route answers when feed-go does not. */
export const NODE_PROXY_UNAVAILABLE_BODY = {
  error: 'This service is temporarily unavailable — please retry.',
} as const;
export const NODE_PROXY_UNAVAILABLE_MESSAGE =
  'This service is temporarily unavailable — please retry.';

export type FeedGoNodeProxyDeps = {
  config: FeedGoNodeProxyConfig;
  fetch?: typeof fetch;
  /** Milliseconds clock for the call duration (production: `performance.now`). */
  now?: () => number;
  record?: (route: FeedGoNodeProxyRoute, outcome: NodeProxyOutcome, reason?: string) => void;
  observeCall?: (route: FeedGoNodeProxyRoute, outcome: NodeProxyOutcome, seconds: number) => void;
};

/** One call's end: the served response, or why there is none. */
type Asked =
  | { outcome: 'served'; res: Response }
  | { outcome: Exclude<NodeProxyOutcome, 'served'>; reason?: string };

function splitTarget(url: string | undefined): { path: string; query: string } {
  const target = url ?? '';
  const q = target.indexOf('?');
  return q < 0
    ? { path: target, query: '' }
    : { path: target.slice(0, q), query: target.slice(q + 1) };
}

export function createFeedGoNodeProxy(deps: FeedGoNodeProxyDeps) {
  const { config } = deps;
  const doFetch = deps.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const now = deps.now ?? (() => performance.now());
  const record = deps.record ?? (() => undefined);
  const observeCall = deps.observeCall ?? (() => undefined);

  /** POST one body to a route's endpoint. Never throws; a served response's body is unread. */
  async function ask(route: FeedGoNodeProxyRoute, path: string, body: string): Promise<Asked> {
    if (!config.base) return { outcome: 'off' };
    const started = now();
    let asked: Asked;
    try {
      const res = await doFetch(new URL(path, config.base).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: fetchTimeoutSignal(nodeProxyTimeoutMs(config, route)),
      });
      const servedBy = res.headers.get(FEED_GO_SERVED_BY_HEADER);
      if (res.status === 200 && servedBy === 'go') {
        asked = { outcome: 'served', res };
      } else {
        res.body?.cancel().catch(() => undefined);
        if (servedBy === 'node') {
          asked = {
            outcome: 'fallback',
            reason: res.headers.get(FEED_GO_HANDBACK_REASON_HEADER) ?? undefined,
          };
        } else {
          asked = { outcome: res.status === 404 ? 'not_found' : 'rejected' };
        }
      }
    } catch (err) {
      const name = (err as { name?: string } | undefined)?.name;
      asked = { outcome: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error' };
    }
    observeCall(route, asked.outcome, (now() - started) / 1000);
    return asked;
  }

  function unavailable(route: FeedGoNodeProxyRoute, outcome: NodeProxyOutcome, reason?: string) {
    record(route, outcome, reason);
    return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: NODE_PROXY_UNAVAILABLE_MESSAGE });
  }

  /**
   * A tRPC procedure's answer from feed-go: the decoded value, or a `SERVICE_UNAVAILABLE` TRPCError
   * (never `NOT_FOUND`). `input` is the procedure's input, sent as the web client sends it
   * (`JSON.stringify(superjson.serialize(input))`); `rawInput`, when the handler has the request's own
   * raw `input` query value, is sent instead, as is.
   */
  async function callTrpc(args: {
    procedure: FeedGoNodeProxyProcedure;
    input?: unknown;
    rawInput?: string;
    req: ForwardedRequestLike;
  }): Promise<unknown> {
    const { procedure, req } = args;
    let body: string;
    try {
      const input = args.rawInput ?? JSON.stringify(superjson.serialize(args.input));
      body = JSON.stringify({ input, headers: pickShadowHeaders(req) });
    } catch {
      throw unavailable(procedure, 'error');
    }
    const asked = await ask(procedure, FEED_GO_NODE_PROXY_TRPC_ROUTES[procedure].path, body);
    if (asked.outcome !== 'served') throw unavailable(procedure, asked.outcome, asked.reason);
    let value: unknown;
    try {
      value = superjson.deserialize(JSON.parse(await asked.res.text()));
    } catch {
      throw unavailable(procedure, 'error');
    }
    record(procedure, 'served');
    return value;
  }

  /** The 503 a REST route answers when feed-go does not. */
  function writeUnavailable(res: NodeProxyRestResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '2');
    res.status(503).json(NODE_PROXY_UNAVAILABLE_BODY);
  }

  /**
   * A REST route's answer from feed-go, written to `res`: the route's own status, headers and body,
   * or a 503 (never a 404 of this helper's own). `credential`, on `v1-images` and `v1-models-id`, is
   * the shadow sampler's description of the request's Authorization credential
   * (`feed-go-shadow-credential.ts`), sent in its place.
   */
  async function serveRest(args: {
    route: FeedGoNodeProxyRestRoute;
    req: NodeProxyRestRequest;
    res: NodeProxyRestResponse;
    credential?: () => string | undefined;
  }): Promise<void> {
    const { route, req, res } = args;
    let body: string;
    try {
      // The query string carries a `?token=` credential itself: never sent.
      if (req.query.token !== undefined) {
        record(route, 'skipped_credential');
        return writeUnavailable(res);
      }
      const { path, query } = splitTarget(req.url);
      const headers = pickShadowHeaders(req);
      if (hasApiCredential(req) && DESCRIBED_CREDENTIAL_ROUTES.has(route) && args.credential) {
        const described = args.credential();
        if (described) headers[FEED_GO_NODE_PROXY_CREDENTIAL_HEADER] = described;
      }
      body =
        route === 'site-search'
          ? // The path keeps its query string (feed-go reads an `etag` there); the input is the body.
            JSON.stringify({ input: JSON.stringify(req.body), path: req.url ?? '', headers })
          : JSON.stringify({ input: query, path, headers });
    } catch {
      record(route, 'error');
      return writeUnavailable(res);
    }
    const asked = await ask(route, FEED_GO_NODE_PROXY_REST_ROUTES[route].path, body);
    if (asked.outcome !== 'served') {
      record(route, asked.outcome, asked.reason);
      return writeUnavailable(res);
    }
    const status = Number(asked.res.headers.get(FEED_GO_ANSWER_STATUS_HEADER));
    let payload: Buffer;
    try {
      if (!Number.isInteger(status) || status < 100 || status > 599) throw new Error('no status');
      payload = Buffer.from(await asked.res.arrayBuffer());
    } catch {
      record(route, 'error');
      return writeUnavailable(res);
    }
    const names = (asked.res.headers.get(FEED_GO_ANSWER_HEADERS_HEADER) ?? '')
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean);
    for (const name of names) {
      const v = asked.res.headers.get(name);
      if (v !== null) res.setHeader(name, v);
    }
    record(route, 'served');
    res.status(status).send(payload);
  }

  return { callTrpc, serveRest };
}

export type FeedGoNodeProxy = ReturnType<typeof createFeedGoNodeProxy>;

/** Runs a metrics call once the (lazily loaded) metrics module is there. Never throws. */
function withMetrics(fn: (m: typeof NodeProxyMetrics) => void): void {
  void import('~/server/prom/feed-go-node-proxy.metrics')
    .then((m) => {
      try {
        fn(m);
      } catch {
        /* never throw from telemetry */
      }
    })
    .catch(() => undefined);
}

let instance: FeedGoNodeProxy | undefined;

function getInstance(): FeedGoNodeProxy {
  instance ??= createFeedGoNodeProxy({
    config: readFeedGoNodeProxyConfig(),
    record: (route, outcome, reason) =>
      withMetrics((m) => m.recordFeedGoNodeProxy(route, outcome, reason)),
    observeCall: (route, outcome, seconds) =>
      withMetrics((m) => m.observeFeedGoNodeProxyCall(route, outcome, seconds)),
  });
  return instance;
}

/** Tests only: rebuild the process instance from the current env on next use. */
export function resetFeedGoNodeProxyForTests() {
  instance = undefined;
}

/** A tRPC procedure's answer from feed-go's node-proxy endpoint (see the module doc). */
export function callFeedGoNodeProxyTrpc(
  args: Parameters<FeedGoNodeProxy['callTrpc']>[0]
): Promise<unknown> {
  return getInstance().callTrpc(args);
}

/** A REST route's answer from feed-go's node-proxy endpoint, written to `res` (see the module doc). */
export function serveFeedGoNodeProxyRest(
  args: Parameters<FeedGoNodeProxy['serveRest']>[0]
): Promise<void> {
  return getInstance().serveRest(args);
}
