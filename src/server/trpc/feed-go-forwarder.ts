import http from 'node:http';
import https from 'node:https';
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import type * as ForwarderMetrics from '~/server/prom/feed-go-forwarder.metrics';
import type { ForwardedRequestLike } from '~/server/trpc/feed-go-forwarded-headers';
import { FEED_GO_FORWARDED_HEADERS, headerValue } from '~/server/trpc/feed-go-forwarded-headers';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { pickSessionCookies } from '~/server/utils/session-cookies';
import { matchWebhookToken } from '~/server/utils/webhook-token';

/**
 * The thin forwarder to the Go feed service (apps/feed-go DESIGN.md §20): what a route's handler
 * becomes once its Node implementation is deleted. Wired: `image.getImagesAsPostsInfinite`
 * (image.router.ts, tRPC), `model.getAll` (`callFeedGoForwardTrpc`, model.router.ts, tRPC), site
 * search (`src/pages/api/search/[...path].ts`, REST), the `GET /api/v1/models` list
 * (`src/pages/api/v1/models/index.ts`, REST), `GET /api/v1/models/[id]`
 * (`src/pages/api/v1/models/[id].ts`, REST), `GET /api/v1/images` (`src/pages/api/v1/images/index.ts`,
 * REST) and `GET /api/v1/model-versions/[id]` (`src/pages/api/v1/model-versions/[id].ts`, REST). Each
 * other route's deletion PR wires its own handler to it.
 *
 * Once a route's Node code is gone, the Go service answers that route's public requests itself and,
 * for that route, never hands one back (`FEED_GO_HANDBACK_OFF`): what it cannot answer is its own 503.
 * The callers that still reach this app directly (a batched tRPC call, a page's in-process SSR call,
 * an API host) are forwarded here to the Go service's PUBLIC route, with `x-feed-go-no-handback: 1`,
 * so even before the route's switch is set a forwarded request is never sent back here: no loop.
 *
 * - **REST** (`serveFeedGoForwardRest`, a Next API route's handler): the original request (method,
 *   path, query, the parsed body re-serialized, every header but the hop-by-hop ones and
 *   `accept-encoding`, the original `host` and the credential included) goes to the Go service's
 *   public route; its status, headers (but the hop-by-hop ones) and body are written back as they are.
 * - **tRPC** (`callFeedGoForwardTrpc`, a procedure's resolver: it runs inside batch calls and SSR
 *   calls, where no one HTTP request is the procedure's): `GET /api/trpc/<procedure>?input=<superjson
 *   input>` with the original request's credential, session cookies, host, region, client-address,
 *   user-agent, verified-crawler and Origin/Referer headers. A result is returned decoded; the Go
 *   service's tRPC error is thrown as a `TRPCError` with the same code (so the same HTTP status).
 * - **A `?token=` credential** (both kinds): the Go service hands back every request carrying one, so
 *   a `?token=` the app reads as the request's credential (no Authorization header, not the webhook
 *   token: `queryTokenBearer`) is sent as `Authorization: Bearer <token>` and every `token` pair is
 *   dropped from the forwarded query; the other pairs are kept as written. On REST only for the routes
 *   in FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES (`site-search`). Any other `?token=` is passed on as
 *   received. The token is never a metric label.
 * - **Anything else** (the env unset, a timeout, a failed call, an answer that is not the route's:
 *   no `x-feed-go-served`, as the mux's own 404 of a release without the route; an envelope that does
 *   not decode) is unavailable: `SERVICE_UNAVAILABLE` (503) on tRPC, a 503 JSON body on REST. 🔴 Never
 *   NOT_FOUND, never a 404 of its own.
 *
 * **Host, origin and client address reach the Go service as the app received them**: the request goes
 * out through `node:http`, which sends the `host` header it is given (fetch replaces it with the
 * connection's), and every other header the Go service reads (`origin`, `referer`, `cf-connecting-ip`,
 * `x-forwarded-for`, `cf-ipcountry`, ...) is copied verbatim. The Go service reads the client address
 * and region only from those headers, never from the connection, so no new header is trusted there: a
 * public client can make it see nothing it could not already send it directly. The one value the
 * forwarder supplies itself is a tRPC call's `origin` when the original request carries neither Origin
 * nor Referer (a page's in-process SSR call, which the app's own origin check never applies to): the
 * request's own site, `https://<host>`.
 *
 * **Timeouts**: the Go service's own budget for the route plus 1 s (it answers its 503 at its budget,
 * so the app never gives up on an answer still coming): 7 s for the routes on its request budget, 91 s
 * for the four that may run under its Node-timeout parity budget (90 s). The shared fetch-timeout
 * off-switch drops the bound.
 *
 * Counted on `civitai_app_feed_go_forward_total` (route, outcome, the Go service's hand-back reason,
 * and the Go status the client received: none for the app's own 503) and
 * `civitai_app_feed_go_forward_call_seconds` (route, call outcome); the metrics module is loaded lazily.
 *
 * 🔴 The forwarded cookie and Authorization are credentials: `FEED_GO_PUBLIC_URL` must be the Go
 * service's listener reached from inside the app's network, never a public hostname.
 */

type ForwardOutcome = ForwarderMetrics.FeedGoForwardOutcome;
type CallOutcome = ForwarderMetrics.FeedGoForwardCallOutcome;
type TRPCErrorCode = ConstructorParameters<typeof TRPCError>[0]['code'];

/** Marks a forwarded request as never to be handed back to this app (the Go service's NoHandbackHeader). */
export const FEED_GO_NO_HANDBACK_HEADER = 'x-feed-go-no-handback';
/** The Go service's answer header naming who wrote it; absent on anything but a route's own answer. */
export const FEED_GO_SERVED_BY = 'x-feed-go-served';
/** The Go service's hand-back reason, on its hand-back-off 503. */
export const FEED_GO_HANDBACK_REASON = 'x-feed-go-handback-reason';

/** The Go service's request budget (6 s) plus 1 s. */
export const FORWARD_REQUEST_BUDGET_TIMEOUT_MS = 7_000;
/** The Go service's Node-timeout parity budget (90 s) plus 1 s. */
export const FORWARD_PARITY_BUDGET_TIMEOUT_MS = 91_000;

export const FEED_GO_FORWARD_TRPC_ROUTES = {
  'image.getImagesAsPostsInfinite': FORWARD_REQUEST_BUDGET_TIMEOUT_MS,
  'model.getAll': FORWARD_PARITY_BUDGET_TIMEOUT_MS,
  'image.getInfinite': FORWARD_PARITY_BUDGET_TIMEOUT_MS,
} as const;
export type FeedGoForwardProcedure = keyof typeof FEED_GO_FORWARD_TRPC_ROUTES;

export const FEED_GO_FORWARD_REST_ROUTES = {
  'v1-images': FORWARD_PARITY_BUDGET_TIMEOUT_MS,
  'v1-models': FORWARD_PARITY_BUDGET_TIMEOUT_MS,
  'v1-models-id': FORWARD_REQUEST_BUDGET_TIMEOUT_MS,
  // On the request budget: serveBudget puts only the list, images and two tRPC routes under the parity one.
  'v1-model-versions': FORWARD_REQUEST_BUDGET_TIMEOUT_MS,
  'site-search': FORWARD_REQUEST_BUDGET_TIMEOUT_MS,
} as const;
export type FeedGoForwardRestRoute = keyof typeof FEED_GO_FORWARD_REST_ROUTES;

/**
 * The REST routes whose `?token=` is sent as `Authorization: Bearer` (queryTokenBearer); on every
 * other REST route the query is forwarded as received. A route is added only once its Node handler
 * reads `?token=` as the credential AND the Go route resolves the header through `bearerToken`
 * (apps/feed-go/internal/auth/bearer.go): `v1-models-id`'s Node handler reads only the header, and its
 * Go `DetailCredential` reads no query, so converting there would turn a token Node ignores into a Go
 * fallback (its deleted Node handler, too, read none: the Go route answers a `?token=` request as any
 * caller's while FEED_GO_V1_BEARER_AUTH is on, which must stay on). `v1-images` is not listed either:
 * its Go route reads `?token=` itself (FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN, which must stay on) and
 * keeps it in `metadata.nextPage`, as Node's handler did, so converting it would drop the token from
 * the next page's URL. Nor is `v1-models` (the list), for the same reason: its Go route reads the
 * query token itself (FEED_GO_V1_MODELS_SERVE_CREDENTIAL) and keeps it in `metadata.nextPage` as its
 * deleted Node handler did, which converting would drop.
 *
 * - `site-search`: its route is `MixedAuthEndpoint`, whose session read (getApiAuthSession →
 *   getServerAuthSession → readRequestBearerToken) takes `?token=` when there is no Authorization
 *   header and it is not the webhook token; the Go route resolves an Authorization header through
 *   `bearerToken` / `resolveBearer` with FEED_GO_SEARCH_SERVE_CREDENTIAL (sitesearch_credential.go),
 *   and hands a `?token=` alone back (`bearer-query-token`).
 *
 * Not `v1-model-versions`: its Node handler was `MixedAuthEndpoint` and read `?token=` as the
 * credential, and its Go route reads it the same way itself (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL,
 * v1ModelVersionsCaller: readRequestBearerToken's order, the Authorization header else the first
 * non-empty `?token=`, through the list's key reading). So the query is forwarded as received; a
 * conversion would only move the token where the Go route already finds it.
 */
export const FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES: ReadonlySet<FeedGoForwardRestRoute> = new Set(
  ['site-search']
);

export type FeedGoForwardRoute = FeedGoForwardProcedure | FeedGoForwardRestRoute;

export function forwardTimeoutMs(route: FeedGoForwardRoute): number {
  return route in FEED_GO_FORWARD_TRPC_ROUTES
    ? FEED_GO_FORWARD_TRPC_ROUTES[route as FeedGoForwardProcedure]
    : FEED_GO_FORWARD_REST_ROUTES[route as FeedGoForwardRestRoute];
}

export type FeedGoForwarderConfig = {
  /** The Go service's public listener (FEED_GO_PUBLIC_URL), or undefined: every call is unavailable. */
  base: URL | undefined;
};

/** Parse the env. A `FEED_GO_PUBLIC_URL` that is not an http(s) URL is unset. */
export function readFeedGoForwarderConfig(
  env: Record<string, string | undefined> = process.env
): FeedGoForwarderConfig {
  const raw = env.FEED_GO_PUBLIC_URL?.trim();
  if (!raw) return { base: undefined };
  try {
    const parsed = new URL(raw);
    return {
      base: parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : undefined,
    };
  } catch {
    return { base: undefined };
  }
}

/** One forwarded call's answer. */
export type ForwardResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};

/** Sends one request (the network boundary; tests inject it). */
export type ForwardSend = (
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: Buffer; signal?: AbortSignal }
) => Promise<ForwardResponse>;

/**
 * `node:http(s)`: unlike fetch, it sends the `host` header it is given, so the Go service sees the
 * original host (its domain colour, cookie names and `nextPage` read it).
 */
export const nodeSend: ForwardSend = (url, init) =>
  new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(
      url,
      { method: init.method, headers: init.headers, signal: init.signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        );
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end(init.body);
  });

/** Hop-by-hop headers (RFC 9110 §7.6.1), never forwarded either way, plus those `connection` names. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

function hopByHop(headers: Record<string, string | string[] | undefined>): Set<string> {
  const out = new Set(HOP_BY_HOP);
  for (const token of (headerValue(headers.connection) ?? '').split(',')) {
    const t = token.trim().toLowerCase();
    if (t) out.add(t);
  }
  return out;
}

/** The headers a tRPC call sends, beyond the shared shadow list (feed-go-forwarded-headers.ts). */
const TRPC_EXTRA_HEADERS = [
  'authorization',
  'cf-connecting-ip',
  'x-forwarded-for',
  'user-agent',
  'origin',
  'referer',
] as const;

/**
 * The headers a tRPC call forwards: the shadow list (host, region, the verified-crawler header), the
 * session cookies only, and the credential, client address, user-agent, Origin and Referer as
 * received; `origin: https://<host>` when the request had neither Origin nor Referer; and the
 * no-hand-back mark.
 */
export function trpcForwardHeaders(req: ForwardedRequestLike): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of [...FEED_GO_FORWARDED_HEADERS, ...TRPC_EXTRA_HEADERS]) {
    const v = headerValue(req.headers[name]);
    if (v) out[name] = v;
  }
  const cookie = pickSessionCookies(headerValue(req.headers.cookie));
  if (cookie) out.cookie = cookie;
  if (!out.origin && !out.referer && out.host) out.origin = `https://${out.host}`;
  out[FEED_GO_NO_HANDBACK_HEADER] = '1';
  return out;
}

/** The headers a REST call forwards: every one received but hop-by-hop, length and encoding. */
export function restForwardHeaders(
  headers: Record<string, string | string[] | undefined>
): Record<string, string> {
  const drop = hopByHop(headers);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const n = name.toLowerCase();
    if (drop.has(n) || n === 'content-length' || n === 'accept-encoding') continue;
    const v = headerValue(value);
    if (v !== undefined) out[n] = v;
  }
  out[FEED_GO_NO_HANDBACK_HEADER] = '1';
  return out;
}

/** An API key's characters: printable ASCII, no space (a key is a hex string). */
const HEADER_SAFE_TOKEN = /^[\x21-\x7e]+$/;

/**
 * The `?token=` value to send to the Go service as `Authorization: Bearer <token>`, or undefined to
 * leave the request as received. It mirrors the app's own reading (`readRequestBearerToken`,
 * src/server/auth/request-bearer-token.ts): a non-empty Authorization header wins and the query is
 * never read; otherwise the FIRST `token` value (URLSearchParams.get) is the credential, unless it is
 * empty or the webhook token, which the app does not read as a bearer. A value that is not printable
 * ASCII without spaces is left as received too: as a header it would not be the same credential (the
 * header's token is its second space-separated part) or could not be sent at all. The Go service hands
 * back any `?token=` request, so only the header form can be answered there.
 */
export function queryTokenBearer(
  authorization: string | undefined,
  firstToken: string | null | undefined
): string | undefined {
  if (authorization) return undefined;
  if (!firstToken || !HEADER_SAFE_TOKEN.test(firstToken)) return undefined;
  if (matchWebhookToken(firstToken)) return undefined;
  return firstToken;
}

/**
 * A raw query string's pairs as a URL's `searchParams` reads them. The leading `&` keeps the
 * URLSearchParams constructor from stripping a leading `?`, which a URL's own query parse never does.
 */
function formParams(query: string): URLSearchParams {
  return new URLSearchParams(`&${query}`);
}

/**
 * A raw query string without its `token` pairs (every one, the key read as URLSearchParams reads it,
 * so `%74oken` too); every other pair is kept exactly as written, in order.
 */
export function withoutTokenPairs(query: string): string {
  return query
    .split('&')
    .filter((pair) => !pair || ![...formParams(pair).keys()].includes('token'))
    .join('&');
}

/** What a REST route's handler receives (a NextApiRequest is one). */
export type ForwardRestRequest = ForwardedRequestLike & {
  method?: string;
  /** The request target as received: path and query string. */
  url?: string;
  /** The parsed body (Next's body parser), re-serialized as JSON unless already a string. */
  body?: unknown;
};

/** What a REST route's handler answers through (a NextApiResponse is one). */
export type ForwardRestResponse = {
  statusCode: number;
  setHeader(name: string, value: string | string[]): unknown;
  /** Read for `keepResponseHeaders` only (a NextApiResponse has it). */
  getHeader?(name: string): unknown;
  end(body?: Buffer | string): unknown;
};

/**
 * Options of one REST forward, for a route that has already answered the request's credential itself
 * (`/api/v1/models/[id]`'s block-scoped calls, whose token `withBlockScope` verified):
 *
 * - `anonymous`: the Go service is asked the public, credential-less form of the request: no
 *   Authorization header, no `token` query pair (`withoutTokenPairs`), no Origin (the app has already
 *   decided that call's CORS). Every other header and query pair is sent as received. No `?token=` is
 *   converted (`FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES` is not read).
 * - `keepResponseHeaders`: header names (lowercase) the app has already set on the response and that
 *   the Go answer must not replace: where the response holds a value for one, the Go service's is
 *   dropped. A name the response does not hold is written from the Go answer as usual.
 *
 * Absent (every other caller), the forward is the request as received and the Go answer's headers
 * win, as before.
 */
export type ForwardRestOptions = {
  anonymous?: boolean;
  keepResponseHeaders?: readonly string[];
};

export const FORWARD_UNAVAILABLE_MESSAGE =
  'This service is temporarily unavailable — please retry.';
export const FORWARD_UNAVAILABLE_BODY = JSON.stringify({ error: FORWARD_UNAVAILABLE_MESSAGE });

export type FeedGoForwarderDeps = {
  config: FeedGoForwarderConfig;
  send?: ForwardSend;
  /** Milliseconds clock for the call duration (production: `performance.now`). */
  now?: () => number;
  /**
   * Counts one call. `status` is the Go route's status when its answer is returned, thrown or written
   * as it is (served, go_status, handed_back); undefined for the app's own 503.
   */
  record?: (
    route: FeedGoForwardRoute,
    outcome: ForwardOutcome,
    reason?: string,
    status?: number
  ) => void;
  observeCall?: (route: FeedGoForwardRoute, outcome: CallOutcome, seconds: number) => void;
  /** Tests only: the REST routes that convert `?token=` (FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES). */
  restQueryTokenRoutes?: ReadonlySet<FeedGoForwardRestRoute>;
};

type Sent =
  | { ok: true; res: ForwardResponse }
  | { ok: false; outcome: Exclude<CallOutcome, 'answered'> | 'off' };

const TRPC_CODES = new Set<string>([
  'PARSE_ERROR',
  'BAD_REQUEST',
  'INTERNAL_SERVER_ERROR',
  'NOT_IMPLEMENTED',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
  'PRECONDITION_REQUIRED',
  'TOO_MANY_REQUESTS',
  'CLIENT_CLOSED_REQUEST',
]);

/**
 * The outcome of an answer the Go route wrote (it carries x-feed-go-served): `handed_back` when it names
 * a hand-back reason (its hand-back-off 503); `served` only for a 200, or Next's 304 to a conditional
 * request (the 200's body is the client's already); `go_status` for any other status it wrote itself
 * (a route's own 4xx such as `[id]`'s 404 or a fixed answer, the 451, a tRPC error, a 503 without a
 * reason). Each is still returned, thrown or written as the Go route wrote it.
 */
export function servedOutcome(status: number, reason: string | undefined): ForwardOutcome {
  if (reason) return 'handed_back';
  return status === 200 || status === 304 ? 'served' : 'go_status';
}

export function createFeedGoForwarder(deps: FeedGoForwarderDeps) {
  const { config } = deps;
  const send = deps.send ?? nodeSend;
  const now = deps.now ?? (() => performance.now());
  const record = deps.record ?? (() => undefined);
  const observeCall = deps.observeCall ?? (() => undefined);
  const restQueryTokenRoutes = deps.restQueryTokenRoutes ?? FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES;

  /** Send one request. Never throws. */
  async function forward(
    route: FeedGoForwardRoute,
    target: string,
    init: { method: string; headers: Record<string, string>; body?: Buffer }
  ): Promise<Sent> {
    if (!config.base) return { ok: false, outcome: 'off' };
    const started = now();
    let sent: Sent;
    try {
      const res = await send(new URL(target, config.base), {
        ...init,
        signal: fetchTimeoutSignal(forwardTimeoutMs(route)),
      });
      // Every answer a Go route writes names who wrote it; the mux's own 404 (a release without the
      // route) and anything in between do not.
      sent = headerValue(res.headers[FEED_GO_SERVED_BY])
        ? { ok: true, res }
        : { ok: false, outcome: 'rejected' };
    } catch (err) {
      const name = (err as { name?: string } | undefined)?.name;
      sent = {
        ok: false,
        outcome: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error',
      };
    }
    // 'off' returned above, before any call: never observed.
    observeCall(
      route,
      sent.ok ? 'answered' : (sent.outcome as CallOutcome),
      (now() - started) / 1000
    );
    return sent;
  }

  function unavailable(route: FeedGoForwardRoute, outcome: ForwardOutcome, reason?: string) {
    record(route, outcome, reason);
    return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: FORWARD_UNAVAILABLE_MESSAGE });
  }

  /**
   * A tRPC procedure's answer from the Go service: the decoded result, the Go service's error as a
   * TRPCError with the same code, or SERVICE_UNAVAILABLE (never NOT_FOUND of its own).
   */
  async function callTrpc(args: {
    procedure: FeedGoForwardProcedure;
    input: unknown;
    req: ForwardedRequestLike;
  }): Promise<unknown> {
    const { procedure, req } = args;
    let target: string;
    let bearer: string | undefined;
    try {
      const params = new URLSearchParams({
        input: JSON.stringify(superjson.serialize(args.input)),
      });
      // A `?token=` the app reads as the credential goes as `Authorization: Bearer` (queryTokenBearer),
      // never in the query; otherwise every `token` value is passed on as received, so the Go service
      // hands a query-token request back rather than reading the cookies.
      const token = req.query.token;
      const tokens = Array.isArray(token) ? token : typeof token === 'string' ? [token] : [];
      bearer = queryTokenBearer(headerValue(req.headers.authorization), tokens[0]);
      if (bearer === undefined) for (const t of tokens) params.append('token', t);
      target = `/api/trpc/${procedure}?${params.toString()}`;
    } catch {
      throw unavailable(procedure, 'error');
    }
    const headers = trpcForwardHeaders(req);
    if (bearer !== undefined) headers.authorization = `Bearer ${bearer}`;
    const sent = await forward(procedure, target, { method: 'GET', headers });
    if (!sent.ok) throw unavailable(procedure, sent.outcome);
    const reason = headerValue(sent.res.headers[FEED_GO_HANDBACK_REASON]);
    let envelope: { result?: { data?: unknown }; error?: unknown };
    try {
      envelope = JSON.parse(sent.res.body.toString('utf8'));
    } catch {
      throw unavailable(procedure, 'rejected');
    }
    if (envelope && typeof envelope === 'object' && envelope.result && 'data' in envelope.result) {
      let value: unknown;
      try {
        value = superjson.deserialize(envelope.result.data as never);
      } catch {
        throw unavailable(procedure, 'rejected');
      }
      record(procedure, servedOutcome(sent.res.status, reason), reason, sent.res.status);
      return value;
    }
    if (envelope && typeof envelope === 'object' && envelope.error) {
      let shape: { message?: unknown; data?: { code?: unknown } } | undefined;
      try {
        shape = superjson.deserialize(envelope.error as never);
      } catch {
        shape = undefined;
      }
      const code = shape?.data?.code;
      if (typeof code === 'string' && TRPC_CODES.has(code)) {
        record(procedure, servedOutcome(sent.res.status, reason), reason, sent.res.status);
        throw new TRPCError({
          code: code as TRPCErrorCode,
          message: typeof shape?.message === 'string' ? shape.message : FORWARD_UNAVAILABLE_MESSAGE,
        });
      }
    }
    throw unavailable(procedure, 'rejected');
  }

  function writeUnavailable(res: ForwardRestResponse) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', '2');
    res.end(FORWARD_UNAVAILABLE_BODY);
  }

  /**
   * A REST route's answer from the Go service written to `res`: its status, headers and body as they
   * are, or a 503 (never a 404 of this helper's own).
   */
  async function serveRest(
    args: {
      route: FeedGoForwardRestRoute;
      req: ForwardRestRequest;
      res: ForwardRestResponse;
    } & ForwardRestOptions
  ): Promise<void> {
    const { route, req, res, anonymous = false, keepResponseHeaders } = args;
    const method = (req.method ?? 'GET').toUpperCase();
    let body: Buffer | undefined;
    try {
      if (req.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        body = Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
      }
    } catch {
      record(route, 'error');
      return writeUnavailable(res);
    }
    const headers = restForwardHeaders(req.headers);
    if (body) headers['content-length'] = String(body.length);
    let target = req.url ?? '/';
    // The query ends at a `#`, as the app's own URL parse ends it.
    const hashAt = target.indexOf('#');
    const queryEnd = hashAt === -1 ? target.length : hashAt;
    const queryAt = target.indexOf('?');
    if (anonymous) {
      delete headers.authorization;
      delete headers.origin;
      if (queryAt !== -1 && queryAt < queryEnd) {
        const kept = withoutTokenPairs(target.slice(queryAt + 1, queryEnd));
        target = target.slice(0, queryAt) + (kept ? `?${kept}` : '') + target.slice(queryEnd);
      }
    } else if (restQueryTokenRoutes.has(route) && queryAt !== -1 && queryAt < queryEnd) {
      const query = target.slice(queryAt + 1, queryEnd);
      const bearer = queryTokenBearer(
        headerValue(req.headers.authorization),
        formParams(query).get('token')
      );
      if (bearer !== undefined) {
        headers.authorization = `Bearer ${bearer}`;
        const kept = withoutTokenPairs(query);
        target = target.slice(0, queryAt) + (kept ? `?${kept}` : '') + target.slice(queryEnd);
      }
    }
    const sent = await forward(route, target, { method, headers, body });
    if (!sent.ok) {
      record(route, sent.outcome);
      return writeUnavailable(res);
    }
    const reason = headerValue(sent.res.headers[FEED_GO_HANDBACK_REASON]);
    record(route, servedOutcome(sent.res.status, reason), reason, sent.res.status);
    const drop = hopByHop(sent.res.headers);
    const keep = new Set(keepResponseHeaders ?? []);
    for (const [name, value] of Object.entries(sent.res.headers)) {
      const n = name.toLowerCase();
      if (value === undefined || drop.has(n) || n === 'content-length') continue;
      if (keep.has(n) && res.getHeader?.(n) !== undefined) continue;
      res.setHeader(n, value);
    }
    res.statusCode = sent.res.status;
    res.end(sent.res.body);
  }

  return { callTrpc, serveRest };
}

export type FeedGoForwarder = ReturnType<typeof createFeedGoForwarder>;

/** Runs a metrics call once the (lazily loaded) metrics module is there. Never throws. */
function withMetrics(fn: (m: typeof ForwarderMetrics) => void): void {
  void import('~/server/prom/feed-go-forwarder.metrics')
    .then((m) => {
      try {
        fn(m);
      } catch {
        /* never throw from telemetry */
      }
    })
    .catch(() => undefined);
}

let instance: FeedGoForwarder | undefined;

function getInstance(): FeedGoForwarder {
  instance ??= createFeedGoForwarder({
    config: readFeedGoForwarderConfig(),
    record: (route, outcome, reason, status) =>
      withMetrics((m) => m.recordFeedGoForward(route, outcome, reason, status)),
    observeCall: (route, outcome, seconds) =>
      withMetrics((m) => m.observeFeedGoForwardCall(route, outcome, seconds)),
  });
  return instance;
}

/** Tests only: rebuild the process instance from the current env on next use. */
export function resetFeedGoForwarderForTests() {
  instance = undefined;
}

/** A tRPC procedure's answer from the Go service's public route (see the module doc). */
export function callFeedGoForwardTrpc(
  args: Parameters<FeedGoForwarder['callTrpc']>[0]
): Promise<unknown> {
  return getInstance().callTrpc(args);
}

/** A REST route's answer from the Go service's public route, written to `res` (see the module doc). */
export function serveFeedGoForwardRest(
  args: Parameters<FeedGoForwarder['serveRest']>[0]
): Promise<void> {
  return getInstance().serveRest(args);
}
