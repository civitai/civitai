/**
 * The thin forwarder to the Go feed service (`~/server/trpc/feed-go-forwarder`): what is forwarded
 * to the Go service's public route, which answers are returned or written as they are, and that
 * everything else is a 503 (`SERVICE_UNAVAILABLE`), never a 404 (apps/feed-go DESIGN.md §20).
 *
 * Driven through `createFeedGoForwarder` with an injected send (the network is the only boundary),
 * plus one loopback check of the real `node:http` send keeping the original Host.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { describe, expect, it, vi } from 'vitest';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import type { FeedGoForwardOutcome } from '~/server/prom/feed-go-forwarder.metrics';
import type {
  FeedGoForwarderConfig,
  FeedGoForwardRestRoute,
  FeedGoForwardRoute,
  ForwardResponse,
  ForwardRestResponse,
  ForwardSend,
} from '~/server/trpc/feed-go-forwarder';
import {
  FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES,
  createFeedGoForwarder,
  forwardTimeoutMs,
  nodeSend,
  servedOutcome,
  readFeedGoForwarderConfig,
} from '~/server/trpc/feed-go-forwarder';

type QueryLike = Partial<Record<string, string | string[]>>;

const BASE = 'http://feed-go.test:8080';
const UNAVAILABLE = 'This service is temporarily unavailable — please retry.';

function harness(
  over: Partial<FeedGoForwarderConfig> = {},
  restQueryTokenRoutes?: ReadonlySet<FeedGoForwardRestRoute>
) {
  const config: FeedGoForwarderConfig = { base: new URL(BASE), ...over };
  const records: [FeedGoForwardRoute, FeedGoForwardOutcome, string | undefined][] = [];
  const send = vi.fn<ForwardSend>();
  const fwd = createFeedGoForwarder({
    config,
    send,
    restQueryTokenRoutes,
    record: (route, outcome, reason) => records.push([route, outcome, reason]),
  });
  const call = (n = 0) => {
    const [url, init] = send.mock.calls[n];
    return { url: url.toString(), ...init };
  };
  return { fwd, send, records, call };
}

function goAnswer(
  status: number,
  body: string,
  headers: Record<string, string> = {}
): ForwardResponse {
  return {
    status,
    headers: { 'x-feed-go-served': 'go', 'content-type': 'application/json', ...headers },
    body: Buffer.from(body),
  };
}

/** The Go service's tRPC error envelope (trpc.WriteAppError) for code/status on path. */
function goError(code: string, httpStatus: number, path: string, message: string) {
  return JSON.stringify({
    error: { json: { message, code: -32603, data: { code, httpStatus, path } } },
  });
}

/** A browser request the procedure's resolver runs for (a batch call or a page's SSR). */
const browserReq = {
  headers: {
    host: 'civitai.example',
    origin: 'https://civitai.example',
    referer: 'https://civitai.example/images',
    'cf-ipcountry': 'GB',
    'cf-connecting-ip': '198.51.100.7',
    'x-forwarded-for': '198.51.100.7, 10.0.0.1',
    'user-agent': 'Mozilla/5.0',
    'x-civitai-verified-bot': 'googlebot',
    authorization: 'Bearer secret-key',
    cookie: 'theme=dark; civ-token=abc; _ga=1',
    'accept-encoding': 'gzip',
    'x-unrelated': 'dropped',
  },
  query: {},
};

async function trpcCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(TRPCError);
    return (err as TRPCError).code;
  }
  throw new Error('resolved; want a TRPCError');
}

describe('callTrpc', () => {
  it('returns the result decoded, from GET /api/trpc/<procedure>?input=<superjson input>', async () => {
    const { fwd, send, records, call } = harness();
    const page = {
      items: [{ id: 4, createdAt: new Date(Date.UTC(2026, 10, 4)) }],
      nextCursor: '4|9',
    };
    send.mockResolvedValueOnce(
      goAnswer(200, JSON.stringify({ result: { data: superjson.serialize(page) } }))
    );
    const value = await fwd.callTrpc({
      procedure: 'image.getInfinite',
      input: { limit: 20 },
      req: browserReq,
    });
    expect(value).toEqual(page);
    expect((value as typeof page).items[0].createdAt).toBeInstanceOf(Date);
    expect(call().method).toBe('GET');
    expect(call().url).toBe(
      'http://feed-go.test:8080/api/trpc/image.getInfinite?input=%7B%22json%22%3A%7B%22limit%22%3A20%7D%7D'
    );
    expect(records).toEqual([['image.getInfinite', 'served', undefined]]);
  });

  it('forwards exactly the credential, session, host, region, address and origin headers', async () => {
    const { fwd, send, call } = harness();
    send.mockResolvedValueOnce(
      goAnswer(200, JSON.stringify({ result: { data: superjson.serialize({}) } }))
    );
    await fwd.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq });
    expect(call().headers).toEqual({
      host: 'civitai.example',
      'cf-ipcountry': 'GB',
      'x-civitai-verified-bot': 'googlebot',
      authorization: 'Bearer secret-key',
      'cf-connecting-ip': '198.51.100.7',
      'x-forwarded-for': '198.51.100.7, 10.0.0.1',
      'user-agent': 'Mozilla/5.0',
      origin: 'https://civitai.example',
      referer: 'https://civitai.example/images',
      cookie: 'civ-token=abc',
      'x-feed-go-no-handback': '1',
    });
  });

  it("supplies the request's own site as Origin when it has neither Origin nor Referer (SSR)", async () => {
    const { fwd, send, call } = harness();
    send.mockResolvedValueOnce(
      goAnswer(200, JSON.stringify({ result: { data: superjson.serialize({}) } }))
    );
    await fwd.callTrpc({
      procedure: 'image.getInfinite',
      input: {},
      req: { headers: { host: 'civitai.example' }, query: {} },
    });
    expect(call().headers).toEqual({
      host: 'civitai.example',
      origin: 'https://civitai.example',
      'x-feed-go-no-handback': '1',
    });
  });

  describe('a ?token= credential', () => {
    async function forwarded(req: { headers: Record<string, string>; query: QueryLike }) {
      const h = harness();
      h.send.mockResolvedValueOnce(
        goAnswer(200, JSON.stringify({ result: { data: superjson.serialize({}) } }))
      );
      await h.fwd.callTrpc({ procedure: 'model.getAll', input: { limit: 3 }, req });
      return h;
    }
    const INPUT = 'input=%7B%22json%22%3A%7B%22limit%22%3A3%7D%7D';

    it('is sent as Authorization: Bearer, never in the query, without an Authorization header', async () => {
      const { call, records } = await forwarded({
        headers: { host: 'civitai.example' },
        query: { token: 'abc123', trpc: 'model.getAll' },
      });
      expect(call().url).toBe(`http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}`);
      expect(call().headers).toEqual({
        host: 'civitai.example',
        origin: 'https://civitai.example',
        authorization: 'Bearer abc123',
        'x-feed-go-no-handback': '1',
      });
      expect(records).toEqual([['model.getAll', 'served', undefined]]);
    });

    it('is the FIRST token value, as the app reads it; every one is dropped', async () => {
      const { call } = await forwarded({ headers: {}, query: { token: ['first', 'second'] } });
      expect(call().url).toBe(`http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}`);
      expect(call().headers.authorization).toBe('Bearer first');
    });

    it('leaves the request as today when an Authorization header is present (the header wins)', async () => {
      const { call } = await forwarded({
        headers: { authorization: 'Bearer header-key' },
        query: { token: 'query-key' },
      });
      expect(call().url).toBe(
        `http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}&token=query-key`
      );
      expect(call().headers.authorization).toBe('Bearer header-key');
    });

    it('adds nothing for an empty ?token=', async () => {
      const { call } = await forwarded({ headers: {}, query: { token: '' } });
      expect(call().url).toBe(`http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}&token=`);
      expect(call().headers.authorization).toBeUndefined();
    });

    it('adds nothing when the first value is empty (`?token=&token=k` is no credential to the app)', async () => {
      const { call } = await forwarded({ headers: {}, query: { token: ['', 'k'] } });
      expect(call().url).toBe(
        `http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}&token=&token=k`
      );
      expect(call().headers.authorization).toBeUndefined();
    });

    it('passes every value on when the first cannot be sent as a header, so Go hands it back', async () => {
      const { call } = await forwarded({ headers: {}, query: { token: ['a b', 'k'] } });
      expect(call().url).toBe(
        `http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}&token=a+b&token=k`
      );
      expect(call().headers.authorization).toBeUndefined();
    });

    it('is not sent as a bearer when it is the webhook token', async () => {
      setEnv({ WEBHOOK_TOKEN: 'hook-secret-7f3a' });
      try {
        const { call } = await forwarded({ headers: {}, query: { token: 'hook-secret-7f3a' } });
        expect(call().url).toBe(
          `http://feed-go.test:8080/api/trpc/model.getAll?${INPUT}&token=hook-secret-7f3a`
        );
        expect(call().headers.authorization).toBeUndefined();
      } finally {
        resetEnv();
      }
    });

    it('is never a metric label', async () => {
      const h = harness();
      h.send.mockResolvedValueOnce(
        goAnswer(503, goError('SERVICE_UNAVAILABLE', 503, 'model.getAll', 'x'), {
          'x-feed-go-handback-reason': 'bearer-key-cache-miss',
        })
      );
      const recorded: unknown[][] = [];
      const observed: unknown[][] = [];
      const fwd = createFeedGoForwarder({
        config: { base: new URL(BASE) },
        send: h.send,
        record: (route, outcome, reason) => recorded.push([route, outcome, reason]),
        observeCall: (route, outcome, seconds) => observed.push([route, outcome, seconds]),
      });
      await expect(
        fwd.callTrpc({
          procedure: 'model.getAll',
          input: {},
          req: { headers: {}, query: { token: 'tok-9d2e' } },
        })
      ).rejects.toBeInstanceOf(TRPCError);
      expect(h.call().headers.authorization).toBe('Bearer tok-9d2e');
      expect(recorded).toEqual([['model.getAll', 'handed_back', 'bearer-key-cache-miss']]);
      expect(observed.map(([route, outcome]) => [route, outcome])).toEqual([
        ['model.getAll', 'answered'],
      ]);
      expect(JSON.stringify([recorded, observed])).not.toContain('tok-9d2e');
    });
  });

  it("throws the Go service's own tRPC error with the same code", async () => {
    const { fwd, send, records } = harness();
    send.mockResolvedValueOnce(
      goAnswer(400, goError('BAD_REQUEST', 400, 'image.getInfinite', 'bad input'))
    );
    const p = fwd.callTrpc({ procedure: 'image.getInfinite', input: {}, req: browserReq });
    await expect(p).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'bad input' });
    expect(records).toEqual([['image.getInfinite', 'go_status', undefined]]);
  });

  it("throws the Go service's hand-back-off 503 as SERVICE_UNAVAILABLE, counted with its reason", async () => {
    const { fwd, send, records } = harness();
    send.mockResolvedValueOnce(
      goAnswer(503, goError('SERVICE_UNAVAILABLE', 503, 'model.getAll', UNAVAILABLE), {
        'x-feed-go-handback-reason': 'personal-hot-lead',
      })
    );
    expect(
      await trpcCode(fwd.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq }))
    ).toBe('SERVICE_UNAVAILABLE');
    expect(records).toEqual([['model.getAll', 'handed_back', 'personal-hot-lead']]);
  });

  it('is SERVICE_UNAVAILABLE, never NOT_FOUND, on a 404 that is not the route (no x-feed-go-served)', async () => {
    const { fwd, send, records } = harness();
    send.mockResolvedValueOnce({
      status: 404,
      headers: {},
      body: Buffer.from('404 page not found'),
    });
    const code = await trpcCode(
      fwd.callTrpc({ procedure: 'image.getInfinite', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
    expect(records).toEqual([['image.getInfinite', 'rejected', undefined]]);
  });

  it('is SERVICE_UNAVAILABLE on a transport failure, a timeout, or the URL unset', async () => {
    const failed = harness();
    failed.send.mockRejectedValueOnce(
      Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })
    );
    expect(
      await trpcCode(failed.fwd.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq }))
    ).toBe('SERVICE_UNAVAILABLE');
    expect(failed.records).toEqual([['model.getAll', 'error', undefined]]);

    const slow = harness();
    slow.send.mockRejectedValueOnce(
      new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    );
    expect(
      await trpcCode(slow.fwd.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq }))
    ).toBe('SERVICE_UNAVAILABLE');
    expect(slow.records).toEqual([['model.getAll', 'timeout', undefined]]);

    const off = harness({ base: undefined });
    expect(
      await trpcCode(off.fwd.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq }))
    ).toBe('SERVICE_UNAVAILABLE');
    expect(off.send).not.toHaveBeenCalled();
    expect(off.records).toEqual([['model.getAll', 'off', undefined]]);
  });
});

/** A NextApiResponse-shaped recorder. */
function recorder() {
  const out = {
    status: 0,
    headers: {} as Record<string, string | string[]>,
    body: undefined as unknown,
  };
  const res: ForwardRestResponse = {
    set statusCode(v: number) {
      out.status = v;
    },
    get statusCode() {
      return out.status;
    },
    setHeader(name, value) {
      out.headers[name.toLowerCase()] = value;
    },
    end(body) {
      out.body = body;
    },
  };
  return { res, out };
}

describe('serveRest', () => {
  it('forwards the original request, credential included, and writes back status, headers and body', async () => {
    const { fwd, send, records, call } = harness();
    const body = '{"error":"No model with id 42"}';
    send.mockResolvedValueOnce({
      status: 404,
      headers: {
        'x-feed-go-served': 'go',
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, no-store',
        etag: '"i8ghaxzmqqv"',
        'content-length': '31',
        connection: 'keep-alive',
        'keep-alive': 'timeout=5',
      },
      body: Buffer.from(body),
    });
    const { res, out } = recorder();
    await fwd.serveRest({
      route: 'v1-models-id',
      req: {
        method: 'GET',
        url: '/api/v1/models/42?x=1',
        headers: {
          host: 'civitai.example',
          authorization: 'Bearer secret-key',
          cookie: 'theme=dark; civ-token=abc',
          'cf-connecting-ip': '198.51.100.7',
          'accept-encoding': 'gzip',
          connection: 'keep-alive, x-hop',
          'x-hop': 'dropped',
          'content-length': '0',
        },
        query: {},
      },
      res,
    });
    expect(call().url).toBe('http://feed-go.test:8080/api/v1/models/42?x=1');
    expect(call().method).toBe('GET');
    expect(call().body).toBeUndefined();
    expect(call().headers).toEqual({
      host: 'civitai.example',
      authorization: 'Bearer secret-key',
      cookie: 'theme=dark; civ-token=abc',
      'cf-connecting-ip': '198.51.100.7',
      'x-feed-go-no-handback': '1',
    });
    expect(out.status).toBe(404);
    expect(out.headers).toEqual({
      'x-feed-go-served': 'go',
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      etag: '"i8ghaxzmqqv"',
    });
    expect(String(out.body)).toBe(body);
    // A 404 the Go route wrote itself is passed on, but never counted as served.
    expect(records).toEqual([['v1-models-id', 'go_status', undefined]]);
  });

  it("re-serializes a site search's parsed JSON body", async () => {
    const { fwd, send, call } = harness();
    send.mockResolvedValueOnce(goAnswer(200, '{"hits":[]}'));
    const { res } = recorder();
    await fwd.serveRest({
      route: 'site-search',
      req: {
        method: 'POST',
        url: '/api/search/indexes/tools_v2/search',
        headers: { 'content-type': 'application/json', 'content-length': '9' },
        query: {},
        body: { q: 't' },
      },
      res,
    });
    expect(call().method).toBe('POST');
    expect(String(call().body)).toBe('{"q":"t"}');
    expect(call().headers).toEqual({
      'content-type': 'application/json',
      'content-length': '9',
      'x-feed-go-no-handback': '1',
    });
  });

  it("writes the Go service's hand-back-off 503 as it is, counted with its reason", async () => {
    const { fwd, send, records } = harness();
    send.mockResolvedValueOnce(
      goAnswer(503, JSON.stringify({ error: UNAVAILABLE }), {
        'x-feed-go-handback-reason': 'v1-image-id',
      })
    );
    const { res, out } = recorder();
    await fwd.serveRest({
      route: 'v1-images',
      req: { url: '/api/v1/images?imageId=5', headers: {}, query: {} },
      res,
    });
    expect(out.status).toBe(503);
    expect(records).toEqual([['v1-images', 'handed_back', 'v1-image-id']]);
  });

  it('answers its own 503, never a 404, when the Go route did not answer', async () => {
    for (const fail of [
      () =>
        Promise.resolve<ForwardResponse>({
          status: 404,
          headers: {},
          body: Buffer.from('404 page not found'),
        }),
      () => Promise.reject(new Error('ECONNRESET')),
    ]) {
      const { fwd, send } = harness();
      send.mockImplementationOnce(fail);
      const { res, out } = recorder();
      await fwd.serveRest({
        route: 'v1-models',
        req: { url: '/api/v1/models', headers: {}, query: {} },
        res,
      });
      expect(out.status).toBe(503);
      expect(String(out.body)).toBe(
        '{"error":"This service is temporarily unavailable — please retry."}'
      );
      expect(out.headers).toEqual({
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': '2',
      });
    }
  });

  describe('a ?token= credential', () => {
    // `v1-models` opted in here only; the shipped opt-in set is empty (pinned below).
    async function forwarded(
      url: string,
      headers: Record<string, string> = {},
      route: FeedGoForwardRestRoute = 'v1-models',
      optIn: ReadonlySet<FeedGoForwardRestRoute> = new Set(['v1-models'])
    ) {
      const h = harness({}, optIn);
      h.send.mockResolvedValueOnce(goAnswer(200, '{"items":[]}'));
      const { res } = recorder();
      await h.fwd.serveRest({
        route,
        req: { method: 'GET', url, headers: { host: 'civitai.example', ...headers }, query: {} },
        res,
      });
      return h;
    }

    it('is sent as Authorization: Bearer and dropped from the query; other pairs kept as written', async () => {
      const { call, records } = await forwarded(
        '/api/v1/models?limit=3&token=abc123&query=a+b%20c&tag=x%2Fy&token=second'
      );
      expect(call().url).toBe(
        'http://feed-go.test:8080/api/v1/models?limit=3&query=a+b%20c&tag=x%2Fy'
      );
      expect(call().headers).toEqual({
        host: 'civitai.example',
        authorization: 'Bearer abc123',
        'x-feed-go-no-handback': '1',
      });
      expect(records).toEqual([['v1-models', 'served', undefined]]);
    });

    it('converts on site-search only by default', () => {
      expect([...FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES]).toEqual(['site-search']);
    });

    // [id]'s Node handler never read `?token=` as a credential (only PublicEndpoint's Vary did), and
    // its Go route decides it the same way with FEED_GO_V1_BEARER_AUTH on (an answer for any caller).
    // Converting it to a bearer would make the Go route look the token up as an API key instead.
    it('passes v1-models-id ?token= through unchanged, adding no Authorization (default opt-in set)', async () => {
      expect(FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES.has('v1-models-id')).toBe(false);
      const { call } = await forwarded(
        '/api/v1/models/42?token=abc123',
        {},
        'v1-models-id',
        FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES
      );
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models/42?token=abc123');
      expect(call().headers).toEqual({ host: 'civitai.example', 'x-feed-go-no-handback': '1' });
    });

    // The list's Go route reads `?token=` itself (FEED_GO_V1_MODELS_SERVE_CREDENTIAL) and keeps it in
    // `metadata.nextPage`, as Node's handler did; converting it would drop it from the next page's URL.
    it('passes v1-models (the list) ?token= through unchanged, adding no Authorization (default opt-in set)', async () => {
      expect(FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES.has('v1-models')).toBe(false);
      const { call } = await forwarded(
        '/api/v1/models?limit=3&token=abc123&query=a+b%20c',
        {},
        'v1-models',
        FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES
      );
      expect(call().url).toBe(
        'http://feed-go.test:8080/api/v1/models?limit=3&token=abc123&query=a+b%20c'
      );
      expect(call().headers).toEqual({ host: 'civitai.example', 'x-feed-go-no-handback': '1' });
    });

    // model-versions' Go route reads `?token=` itself, as Node's MixedAuthEndpoint did
    // (FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL): forwarded as received.
    it('passes v1-model-versions ?token= through unchanged, adding no Authorization (default opt-in set)', async () => {
      expect(FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES.has('v1-model-versions')).toBe(false);
      const { call } = await forwarded(
        '/api/v1/model-versions/7?token=abc123',
        {},
        'v1-model-versions',
        FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES
      );
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/model-versions/7?token=abc123');
      expect(call().headers).toEqual({ host: 'civitai.example', 'x-feed-go-no-handback': '1' });
    });

    // v1-images reads `?token=` itself (FEED_GO_V1_IMAGES_SERVE_QUERY_TOKEN) and keeps it in
    // `metadata.nextPage`, as Node did: converting it would drop it from the next page's URL.
    it('passes v1-images ?token= through unchanged, adding no Authorization (default opt-in set)', async () => {
      const { call } = await forwarded(
        '/api/v1/images?limit=2&token=abc123',
        {},
        'v1-images',
        FEED_GO_FORWARD_REST_QUERY_TOKEN_ROUTES
      );
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/images?limit=2&token=abc123');
      expect(call().headers).toEqual({ host: 'civitai.example', 'x-feed-go-no-handback': '1' });
    });

    it("reads no token past a `#`, as the app's URL parse ends the query there", async () => {
      const { call } = await forwarded('/api/v1/models?a=1#&token=k');
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?a=1#&token=k');
      expect(call().headers.authorization).toBeUndefined();
    });

    it('drops an escaped `token` key too, and the `?` when nothing else is left', async () => {
      const { call } = await forwarded('/api/v1/models?%74oken=abc123');
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models');
      expect(call().headers.authorization).toBe('Bearer abc123');
    });

    it('leaves the request as today when an Authorization header is present (the header wins)', async () => {
      const { call } = await forwarded('/api/v1/models?limit=3&token=query-key', {
        authorization: 'Bearer header-key',
      });
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?limit=3&token=query-key');
      expect(call().headers.authorization).toBe('Bearer header-key');
    });

    it('adds nothing for an empty ?token=', async () => {
      const { call } = await forwarded('/api/v1/models?limit=3&token=');
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?limit=3&token=');
      expect(call().headers.authorization).toBeUndefined();
    });

    it('adds nothing when the first value is empty (`?token=&token=k` is no credential to the app)', async () => {
      const { call } = await forwarded('/api/v1/models?token=&token=k');
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?token=&token=k');
      expect(call().headers.authorization).toBeUndefined();
    });

    it('is not sent as a bearer when it is the webhook token', async () => {
      setEnv({ WEBHOOK_TOKEN: 'hook-secret-7f3a' });
      try {
        const { call } = await forwarded('/api/v1/models?token=hook-secret-7f3a');
        expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?token=hook-secret-7f3a');
        expect(call().headers.authorization).toBeUndefined();
      } finally {
        resetEnv();
      }
    });

    it('is not sent as a bearer when a header could not carry it as the same credential', async () => {
      const { call } = await forwarded('/api/v1/models?token=a%20b');
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models?token=a%20b');
      expect(call().headers.authorization).toBeUndefined();
    });

    it('is never a metric label', async () => {
      const h = harness();
      h.send.mockResolvedValueOnce(
        goAnswer(503, '{"error":"x"}', { 'x-feed-go-handback-reason': 'bearer-key-cache-miss' })
      );
      const recorded: unknown[][] = [];
      const observed: unknown[][] = [];
      const fwd = createFeedGoForwarder({
        config: { base: new URL(BASE) },
        send: h.send,
        record: (route, outcome, reason) => recorded.push([route, outcome, reason]),
        observeCall: (route, outcome, seconds) => observed.push([route, outcome, seconds]),
        restQueryTokenRoutes: new Set(['v1-models']),
      });
      const { res } = recorder();
      await fwd.serveRest({
        route: 'v1-models',
        req: { method: 'GET', url: '/api/v1/models?token=tok-9d2e', headers: {}, query: {} },
        res,
      });
      expect(h.call().headers.authorization).toBe('Bearer tok-9d2e');
      expect(recorded).toEqual([['v1-models', 'handed_back', 'bearer-key-cache-miss']]);
      expect(observed.map(([route, outcome]) => [route, outcome])).toEqual([
        ['v1-models', 'answered'],
      ]);
      expect(JSON.stringify([recorded, observed])).not.toContain('tok-9d2e');
    });
  });

  // The options a route that answered the credential itself passes (/api/v1/models/[id]'s
  // block-scoped calls). Without them every caller's forward is unchanged (the cases above).
  describe('anonymous and keepResponseHeaders', () => {
    const KEY = 'eyJhbGciOiJSUzI1NiJ9.e30.sig-7731'; // gitleaks:allow synthetic test key
    const keyed = {
      host: 'civitai.example',
      authorization: `Bearer ${KEY}`,
      origin: 'https://app-7731.example',
      cookie: 'theme=dark',
      'cf-ipcountry': 'DE',
    };

    async function serve(
      opts: { anonymous?: boolean; keepResponseHeaders?: readonly string[] },
      url = `/api/v1/models/42?token=${KEY}&nsfw=true&%74oken=x`,
      preset: Record<string, string> = {}
    ) {
      const h = harness();
      h.send.mockResolvedValueOnce(
        goAnswer(200, '{"id":42}', {
          'cache-control': 'private, no-store',
          vary: 'Authorization',
          etag: '"go-etag"',
          'access-control-expose-headers': 'Retry-After',
        })
      );
      const { res, out } = recorder();
      for (const [k, v] of Object.entries(preset)) out.headers[k] = v;
      const withGet = { ...res, getHeader: (name: string) => out.headers[name.toLowerCase()] };
      Object.defineProperty(withGet, 'statusCode', {
        get: () => out.status,
        set: (v: number) => (out.status = v),
      });
      await h.fwd.serveRest({
        route: 'v1-models-id',
        req: { method: 'GET', url, headers: keyed, query: {} },
        res: withGet,
        ...opts,
      });
      return { ...h, out };
    }

    it('anonymous: no Authorization, no Origin, no token pair (any spelling); everything else as received', async () => {
      const { call, out } = await serve({ anonymous: true });
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models/42?nsfw=true');
      expect(call().headers).toEqual({
        host: 'civitai.example',
        cookie: 'theme=dark',
        'cf-ipcountry': 'DE',
        'x-feed-go-no-handback': '1',
      });
      expect(JSON.stringify(call())).not.toContain(KEY);
      expect(out.status).toBe(200);
      expect(out.body).toEqual(Buffer.from('{"id":42}'));
    });

    it('anonymous with only a token pair in the query leaves no `?`', async () => {
      const { call } = await serve({ anonymous: true }, `/api/v1/models/42?token=${KEY}`);
      expect(call().url).toBe('http://feed-go.test:8080/api/v1/models/42');
    });

    it('control: without the option the same request is forwarded as received', async () => {
      const { call } = await serve({});
      expect(call().url).toBe(
        `http://feed-go.test:8080/api/v1/models/42?token=${KEY}&nsfw=true&%74oken=x`
      );
      expect(call().headers.authorization).toBe(`Bearer ${KEY}`);
      expect(call().headers.origin).toBe('https://app-7731.example');
    });

    it("keepResponseHeaders: a kept header the app already set wins; one it did not set is the Go answer's", async () => {
      const { out } = await serve(
        { keepResponseHeaders: ['cache-control', 'access-control-expose-headers', 'vary'] },
        '/api/v1/models/42',
        {
          'cache-control': 'private, no-store, no-cache, must-revalidate, max-age=0',
          'access-control-expose-headers': 'Retry-After, Deprecation, Link',
        }
      );
      expect(out.headers['cache-control']).toBe(
        'private, no-store, no-cache, must-revalidate, max-age=0'
      );
      expect(out.headers['access-control-expose-headers']).toBe('Retry-After, Deprecation, Link');
      // Kept, but not set by the app: the Go answer's.
      expect(out.headers.vary).toBe('Authorization');
      // Not kept: the Go answer's, as always.
      expect(out.headers.etag).toBe('"go-etag"');
    });

    it("control: without keepResponseHeaders the Go answer's headers replace the app's", async () => {
      const { out } = await serve({}, '/api/v1/models/42', { 'cache-control': 'app-value' });
      expect(out.headers['cache-control']).toBe('private, no-store');
    });
  });
});

describe('outcome', () => {
  it('counts served only for a 200 (or a 304) without a hand-back reason', () => {
    const cases: [number, string | undefined, string][] = [
      [200, undefined, 'served'],
      [304, undefined, 'served'],
      [404, undefined, 'go_status'],
      [400, undefined, 'go_status'],
      [451, undefined, 'go_status'],
      // The Go tRPC route's own INTERNAL_SERVER_ERROR 503 (no fallback upstream), no reason.
      [503, undefined, 'go_status'],
      [503, 'v1-image-id', 'handed_back'],
      [200, 'bearer-token', 'handed_back'],
    ];
    for (const [status, reason, want] of cases) {
      expect([status, reason, servedOutcome(status, reason)]).toEqual([status, reason, want]);
    }
  });

  it('writes a Go 503 without a reason as it is, counted go_status, not served', async () => {
    const { fwd, send, records } = harness();
    send.mockResolvedValueOnce(goAnswer(503, 'unavailable'));
    const { res, out } = recorder();
    await fwd.serveRest({
      route: 'v1-images',
      req: { url: '/api/v1/images', headers: {}, query: {} },
      res,
    });
    expect(out.status).toBe(503);
    expect(records).toEqual([['v1-images', 'go_status', undefined]]);
  });
});

describe('config and transport', () => {
  it('reads the base from FEED_GO_PUBLIC_URL and refuses anything but http(s)', () => {
    expect(
      readFeedGoForwarderConfig({ FEED_GO_PUBLIC_URL: 'http://feed-go.test:8080' }).base?.href
    ).toBe('http://feed-go.test:8080/');
    expect(
      readFeedGoForwarderConfig({ FEED_GO_PUBLIC_URL: 'ftp://feed-go.test' }).base
    ).toBeUndefined();
    expect(readFeedGoForwarderConfig({}).base).toBeUndefined();
  });

  it("bounds each route by the Go service's budget for it plus 1 s", () => {
    const want: Record<FeedGoForwardRoute, number> = {
      'image.getImagesAsPostsInfinite': 7_000,
      'model.getAll': 91_000,
      'image.getInfinite': 91_000,
      'v1-images': 91_000,
      'v1-models': 91_000,
      'v1-models-id': 7_000,
      'v1-model-versions': 7_000,
      'site-search': 7_000,
    };
    for (const [route, ms] of Object.entries(want)) {
      expect(forwardTimeoutMs(route as FeedGoForwardRoute)).toBe(ms);
    }
  });

  it('sends the original Host through node:http (fetch would replace it)', async () => {
    const seen: string[] = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.host ?? '');
      res.setHeader('x-feed-go-served', 'go');
      res.end('ok');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const res = await nodeSend(new URL(`http://127.0.0.1:${port}/api/v1/images`), {
        method: 'GET',
        headers: { host: 'civitai.example' },
      });
      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe('ok');
      expect(seen).toEqual(['civitai.example']);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
