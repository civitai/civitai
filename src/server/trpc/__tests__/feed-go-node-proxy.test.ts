/**
 * The node-proxy client (`~/server/trpc/feed-go-node-proxy`): what is sent to feed-go's node-proxy
 * endpoints, which answers are returned or written, and that everything else is a 503
 * (`SERVICE_UNAVAILABLE`), never a 404 (apps/feed-go DESIGN.md §20).
 *
 * Driven through `createFeedGoNodeProxy` with an injected fetch (the network is the only boundary).
 */
import { TRPCError } from '@trpc/server';
import superjson from 'superjson';
import { describe, expect, it, vi } from 'vitest';
import type { FeedGoNodeProxyOutcome } from '~/server/prom/feed-go-node-proxy.metrics';
import type {
  FeedGoNodeProxyConfig,
  FeedGoNodeProxyRoute,
  NodeProxyRestResponse,
} from '~/server/trpc/feed-go-node-proxy';
import {
  createFeedGoNodeProxy,
  nodeProxyTimeoutMs,
  readFeedGoNodeProxyConfig,
} from '~/server/trpc/feed-go-node-proxy';

const BASE = 'http://feed-go.test:9090';

function harness(over: Partial<FeedGoNodeProxyConfig> = {}) {
  const config: FeedGoNodeProxyConfig = { base: new URL(BASE), timeoutMs: undefined, ...over };
  const records: [FeedGoNodeProxyRoute, FeedGoNodeProxyOutcome, string | undefined][] = [];
  const fetchMock = vi.fn<typeof fetch>();
  const proxy = createFeedGoNodeProxy({
    config,
    fetch: fetchMock,
    record: (route, outcome, reason) => records.push([route, outcome, reason]),
  });
  /** The JSON body of the n-th call. */
  const sent = (n = 0) => {
    const init = fetchMock.mock.calls[n]?.[1];
    return JSON.parse(String(init?.body)) as {
      input: string;
      path?: string;
      headers: Record<string, string>;
    };
  };
  return { proxy, fetchMock, records, sent };
}

function served(body: string, headers: Record<string, string> = {}) {
  return new Response(body, {
    status: 200,
    headers: { 'x-feed-go-served': 'go', 'content-type': 'application/json', ...headers },
  });
}

function handedBack(reason: string) {
  return new Response(null, {
    status: 204,
    headers: { 'x-feed-go-served': 'node', 'x-feed-go-handback-reason': reason },
  });
}

/** A browser request to the route: what the thin handler hands the client. */
const browserReq = {
  headers: {
    host: 'civitai.example',
    'cf-ipcountry': 'GB',
    'x-civitai-verified-bot': 'googlebot',
    cookie: 'theme=dark; civ-token=abc; _ga=1',
    'user-agent': 'Mozilla/5.0',
    'x-forwarded-for': '198.51.100.7',
  },
  query: {},
};

async function unavailableCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(TRPCError);
    return (err as TRPCError).code;
  }
  throw new Error('resolved; want a TRPCError');
}

describe('callTrpc', () => {
  it('returns a served answer decoded, posting the input and the forwarded headers', async () => {
    const { proxy, fetchMock, records, sent } = harness();
    const page = {
      items: [{ id: 4, createdAt: new Date(Date.UTC(2026, 10, 4)) }],
      nextCursor: '4|9',
    };
    fetchMock.mockResolvedValueOnce(served(JSON.stringify(superjson.serialize(page))));
    const input = { limit: 20, cursor: undefined, period: 'Week' };
    const value = await proxy.callTrpc({ procedure: 'image.getInfinite', input, req: browserReq });
    expect(value).toEqual(page);
    expect((value as typeof page).items[0].createdAt).toBeInstanceOf(Date);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://feed-go.test:9090/internal/node-proxy/image.getInfinite'
    );
    expect(fetchMock.mock.calls[0][1]?.method).toBe('POST');
    expect(sent().input).toBe(
      '{"json":{"limit":20,"cursor":null,"period":"Week"},"meta":{"values":{"cursor":["undefined"]},"v":1}}'
    );
    expect(records).toEqual([['image.getInfinite', 'served', undefined]]);
  });

  it('forwards exactly the shadow header set: session cookie only, an API key only as present', async () => {
    const { proxy, fetchMock, sent } = harness();
    fetchMock.mockResolvedValueOnce(served(JSON.stringify(superjson.serialize({ items: [] }))));
    await proxy.callTrpc({
      procedure: 'model.getAll',
      rawInput: '{"json":{"limit":10}}',
      req: {
        ...browserReq,
        headers: { ...browserReq.headers, authorization: 'Bearer secret-key' },
      },
    });
    expect(sent()).toEqual({
      input: '{"json":{"limit":10}}',
      headers: {
        host: 'civitai.example',
        'cf-ipcountry': 'GB',
        'x-civitai-verified-bot': 'googlebot',
        cookie: 'civ-token=abc',
        authorization: 'present',
      },
    });
    expect(String(fetchMock.mock.calls[0][1]?.body)).not.toContain('secret-key');
  });

  it('throws SERVICE_UNAVAILABLE (never NOT_FOUND) on a hand-back, counted with its reason', async () => {
    const { proxy, fetchMock, records } = harness();
    fetchMock.mockResolvedValueOnce(handedBack('bulkhead'));
    const code = await unavailableCode(
      proxy.callTrpc({ procedure: 'image.getImagesAsPostsInfinite', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(code).not.toBe('NOT_FOUND');
    expect(records).toEqual([['image.getImagesAsPostsInfinite', 'fallback', 'bulkhead']]);
  });

  it('throws SERVICE_UNAVAILABLE, not NOT_FOUND, when feed-go has no such endpoint (its 404)', async () => {
    const { proxy, fetchMock, records } = harness();
    fetchMock.mockResolvedValueOnce(new Response('404 page not found', { status: 404 }));
    const code = await unavailableCode(
      proxy.callTrpc({ procedure: 'model.getAll', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(records).toEqual([['model.getAll', 'not_found', undefined]]);
  });

  it('throws SERVICE_UNAVAILABLE without calling when FEED_GO_SHADOW_URL is unset', async () => {
    const { proxy, fetchMock, records } = harness({ base: undefined });
    const code = await unavailableCode(
      proxy.callTrpc({ procedure: 'image.getInfinite', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(records).toEqual([['image.getInfinite', 'off', undefined]]);
  });

  it('throws SERVICE_UNAVAILABLE when feed-go does not answer within the timeout', async () => {
    const { proxy, fetchMock, records } = harness({ timeoutMs: 20 });
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const code = await unavailableCode(
      proxy.callTrpc({ procedure: 'image.getInfinite', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(records).toEqual([['image.getInfinite', 'timeout', undefined]]);
  });

  it('throws SERVICE_UNAVAILABLE on a served answer that does not decode', async () => {
    const { proxy, fetchMock, records } = harness();
    fetchMock.mockResolvedValueOnce(served('not json'));
    const code = await unavailableCode(
      proxy.callTrpc({ procedure: 'image.getInfinite', input: {}, req: browserReq })
    );
    expect(code).toBe('SERVICE_UNAVAILABLE');
    expect(records).toEqual([['image.getInfinite', 'error', undefined]]);
  });
});

/** A NextApiResponse-shaped recorder. */
function recorder() {
  const out = {
    status: 0,
    headers: {} as Record<string, string>,
    body: undefined as Buffer | undefined,
    json: undefined as unknown,
  };
  const res: NodeProxyRestResponse = {
    status(code) {
      out.status = code;
      return res;
    },
    setHeader(name, value) {
      out.headers[name.toLowerCase()] = value;
    },
    send(body) {
      out.body = body;
    },
    json(body) {
      out.json = body;
    },
  };
  return { res, out };
}

describe('serveRest', () => {
  it("writes feed-go's answer: its own status, the headers it lists, and the body", async () => {
    const { proxy, fetchMock, records, sent } = harness();
    const body = '{"error":"No model with id 42"}';
    fetchMock.mockResolvedValueOnce(
      served(body, {
        'x-feed-go-answer-status': '404',
        'x-feed-go-answer-headers': 'Cache-Control, Content-Type, Etag, Vary',
        'cache-control': 'private, no-store',
        'content-type': 'application/json; charset=utf-8',
        etag: '"i8ghaxzmqqv"',
        vary: 'Authorization',
        // Not listed: this response's own, never copied.
        'x-feed-go-version': 'v0.0.66',
      })
    );
    const { res, out } = recorder();
    await proxy.serveRest({
      route: 'v1-models-id',
      req: { url: '/api/v1/models/42?x=1', headers: { host: 'civitai.example' }, query: {} },
      res,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://feed-go.test:9090/internal/node-proxy/api/v1/models/id'
    );
    expect(sent()).toEqual({
      input: 'x=1',
      path: '/api/v1/models/42',
      headers: { host: 'civitai.example' },
    });
    expect(out.status).toBe(404);
    expect(out.headers).toEqual({
      'cache-control': 'private, no-store',
      'content-type': 'application/json; charset=utf-8',
      etag: '"i8ghaxzmqqv"',
      vary: 'Authorization',
    });
    expect(out.body?.toString()).toBe(body);
    expect(records).toEqual([['v1-models-id', 'served', undefined]]);
  });

  it('answers a hand-back with a 503 JSON body, no-store and Retry-After; never a 404', async () => {
    for (const answer of [
      handedBack('v1-models-session-cookie'),
      new Response('', { status: 404 }),
    ]) {
      const { proxy, fetchMock } = harness();
      fetchMock.mockResolvedValueOnce(answer);
      const { res, out } = recorder();
      await proxy.serveRest({
        route: 'v1-models',
        req: { url: '/api/v1/models', headers: {}, query: {} },
        res,
      });
      expect(out.status).toBe(503);
      expect(out.json).toEqual({
        error: 'This service is temporarily unavailable — please retry.',
      });
      expect(out.headers).toEqual({ 'cache-control': 'no-store', 'retry-after': '2' });
      expect(out.body).toBeUndefined();
    }
  });

  it('answers a 503 when the served answer carries no readable status', async () => {
    const { proxy, fetchMock, records } = harness();
    fetchMock.mockResolvedValueOnce(served('{}'));
    const { res, out } = recorder();
    await proxy.serveRest({
      route: 'v1-images',
      req: { url: '/api/v1/images', headers: {}, query: {} },
      res,
    });
    expect(out.status).toBe(503);
    expect(records).toEqual([['v1-images', 'error', undefined]]);
  });

  it('never sends a ?token= request (its query string is the credential): a 503', async () => {
    const { proxy, fetchMock, records } = harness();
    const { res, out } = recorder();
    await proxy.serveRest({
      route: 'v1-images',
      req: { url: '/api/v1/images?token=secret', headers: {}, query: { token: 'secret' } },
      res,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(out.status).toBe(503);
    expect(records).toEqual([['v1-images', 'skipped_credential', undefined]]);
  });

  it("sends an Authorization credential's description where feed-go reads one, never the key", async () => {
    for (const [route, url, described] of [
      ['v1-models-id', '/api/v1/models/42', true],
      ['v1-images', '/api/v1/images?limit=2', true],
      ['v1-models', '/api/v1/models?limit=2', false],
    ] as const) {
      const { proxy, fetchMock, sent } = harness();
      fetchMock.mockResolvedValueOnce(handedBack('bearer-token'));
      const { res } = recorder();
      await proxy.serveRest({
        route,
        req: { url, headers: { authorization: 'Bearer secret-key' }, query: {} },
        res,
        credential: () => 'key:abc',
      });
      const want: Record<string, string> = { authorization: 'present' };
      if (described) want['x-feed-go-credential'] = 'key:abc';
      expect(sent().headers).toEqual(want);
      expect(String(fetchMock.mock.calls[0][1]?.body)).not.toContain('secret-key');
    }
  });

  it("sends a site search's JSON body as its input and its full target as the path", async () => {
    const { proxy, fetchMock, sent } = harness();
    fetchMock.mockResolvedValueOnce(
      served('{"hits":[]}', {
        'x-feed-go-answer-status': '200',
        'x-feed-go-answer-headers': 'Content-Type',
      })
    );
    const { res, out } = recorder();
    await proxy.serveRest({
      route: 'site-search',
      req: { url: '/api/search/indexes/tools_v2/search', headers: {}, query: {}, body: { q: 't' } },
      res,
    });
    expect(sent()).toEqual({
      input: '{"q":"t"}',
      path: '/api/search/indexes/tools_v2/search',
      headers: {},
    });
    expect(out.status).toBe(200);
    expect(out.headers).toEqual({ 'content-type': 'application/json' });
  });
});

describe('config', () => {
  it('reads the base from FEED_GO_SHADOW_URL and refuses anything but http(s)', () => {
    expect(
      readFeedGoNodeProxyConfig({ FEED_GO_SHADOW_URL: 'http://feed-go.test:9090' }).base?.href
    ).toBe('http://feed-go.test:9090/');
    expect(
      readFeedGoNodeProxyConfig({ FEED_GO_SHADOW_URL: 'ftp://feed-go.test' }).base
    ).toBeUndefined();
    expect(readFeedGoNodeProxyConfig({}).base).toBeUndefined();
  });

  it("bounds each route by feed-go's budget for it plus 1 s, unless overridden", () => {
    const config = readFeedGoNodeProxyConfig({ FEED_GO_SHADOW_URL: BASE });
    const want: Record<FeedGoNodeProxyRoute, number> = {
      'image.getImagesAsPostsInfinite': 7_000,
      'model.getAll': 91_000,
      'image.getInfinite': 91_000,
      'v1-images': 91_000,
      'v1-models': 91_000,
      'v1-models-id': 7_000,
      'site-search': 7_000,
    };
    for (const [route, ms] of Object.entries(want)) {
      expect(nodeProxyTimeoutMs(config, route as FeedGoNodeProxyRoute)).toBe(ms);
    }
    const over = readFeedGoNodeProxyConfig({
      FEED_GO_SHADOW_URL: BASE,
      FEED_GO_NODE_PROXY_TIMEOUT_MS: '2500',
    });
    expect(nodeProxyTimeoutMs(over, 'model.getAll')).toBe(2_500);
    expect(nodeProxyTimeoutMs(over, 'site-search')).toBe(2_500);
  });
});
