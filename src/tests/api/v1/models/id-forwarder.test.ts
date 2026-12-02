import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `GET /api/v1/models/[id]` after Node's implementation was deleted: the route keeps its wrappers
 * (`withBlockScope` over `PublicEndpoint`: the block-app CORS and block-token refusals, request
 * metrics, the CORS preflight, Vary, the default cache headers) and the id's 400 (its schema, which
 * reads no database), and answers everything else through the thin forwarder to the Go feed service
 * (feed-go-forwarder.ts, apps/feed-go DESIGN.md §20.7). Driven through the real default export, the
 * real wrappers and the real forwarder, on the real `node:http` request and response classes; the Go
 * service is a loopback server (the network is the boundary). Nothing of the app's own is mocked:
 * only the Axiom wrapper and the 5xx counter (process boundaries), and the database client (the
 * canonical mock). The region policy's 451 runs in the app's middleware before this route. The
 * block-token cells (a bad JWT's 401, revocation, approval) are pinned on this route by
 * src/tests/api/v1/blocks/block-token-auth.characterisation.rest.test.ts.
 */

vi.hoisted(() => {
  process.env.NEXTAUTH_SECRET ??= 'test-nextauth-secret';
});

vi.mock('@civitai/next-axiom', () => ({
  withAxiom:
    (h: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      h(...args),
}));
vi.mock('~/server/prom/http-errors', () => ({ instrumentApiResponse: vi.fn() }));

import '~/__tests__/mocks/db.mock';
import { resetFeedGoForwarderForTests } from '~/server/trpc/feed-go-forwarder';
import { createRealApiPair } from '~/server/utils/__tests__/real-api-response';
import handler from '~/pages/api/v1/models/[id]';

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders };
type Answer = { status: number; headers: Record<string, string>; body: string };
const go = {
  seen: [] as Seen[],
  answer: { status: 200, headers: {}, body: '' } as Answer,
};
let server: http.Server;
let base = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      go.seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      res.writeHead(go.answer.status, go.answer.headers);
      res.end(go.answer.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  delete process.env.FEED_GO_PUBLIC_URL;
  resetFeedGoForwarderForTests();
  await new Promise((r) => server.close(r));
});
beforeEach(() => {
  go.seen = [];
  process.env.FEED_GO_PUBLIC_URL = base;
  resetFeedGoForwarderForTests();
});

/** The Go service's served model: its own body bytes and headers (§16.8). */
const SERVED_BODY =
  '{"id":42,"name":"A","modelVersions":[{"id":7,"name":"v1","files":[],"images":[]}]}';
function goServed(): Answer {
  return {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store',
      vary: 'Authorization',
      etag: '"go-etag"',
      'x-feed-go-served': 'go',
    },
    body: SERVED_BODY,
  };
}

/** The Go service's hand-back-off 503 (handback_off.go's REST answer). */
function goHandBackOff(reason: string): Answer {
  return {
    status: 503,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': '2',
      'x-feed-go-served': 'go',
      'x-feed-go-handback-reason': reason,
    },
    body: '{"error":"This service is temporarily unavailable — please retry."}',
  };
}

const UNAVAILABLE = '{"error":"This service is temporarily unavailable — please retry."}';

/** One request through the route; the answer's status, headers and body as written. */
async function call(
  opts: { method?: string; id?: string; query?: string; headers?: Record<string, string> } = {}
) {
  const id = opts.id ?? '42';
  const query = opts.query ?? '';
  const { req, res, header } = createRealApiPair({
    method: opts.method ?? 'GET',
    url: `/api/v1/models/${id}${query ? `?${query}` : ''}`,
    // Next puts the dynamic segment beside the query's own keys.
    query: { ...Object.fromEntries(new URLSearchParams(query)), id },
    headers: { host: 'civitai.example', 'cf-connecting-ip': '192.0.2.7', ...opts.headers },
  });
  const chunks: Buffer[] = [];
  const end = res.end.bind(res) as (...args: unknown[]) => unknown;
  (res as unknown as { end: (...args: unknown[]) => unknown }).end = (...args: unknown[]) => {
    const [chunk] = args;
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
    return end(...args);
  };
  await (handler as (req: unknown, res: unknown) => Promise<void>)(req, res);
  return {
    status: res.statusCode,
    header,
    body: Buffer.concat(chunks).toString('utf8'),
  };
}

describe('GET /api/v1/models/[id] through the forwarder', () => {
  it("writes the Go service's answer as it came, asking its public route with the request as sent", async () => {
    go.answer = goServed();
    const got = await call({ headers: { cookie: 'theme=dark' } });
    expect(got.status).toBe(200);
    expect(got.body).toBe(SERVED_BODY);
    expect(got.header('content-type')).toBe('application/json; charset=utf-8');
    expect(got.header('etag')).toBe('"go-etag"');
    expect(got.header('x-feed-go-served')).toBe('go');
    expect(go.seen).toHaveLength(1);
    const [seen] = go.seen;
    expect(seen.method).toBe('GET');
    expect(seen.url).toBe('/api/v1/models/42');
    expect(seen.headers['x-feed-go-no-handback']).toBe('1');
    expect(seen.headers.host).toBe('civitai.example');
    expect(seen.headers.cookie).toBe('theme=dark');
    expect(seen.headers['cf-connecting-ip']).toBe('192.0.2.7');
  });

  it("the Go service's Cache-Control and Vary replace the wrapper's (its answer decides them)", async () => {
    go.answer = {
      ...goServed(),
      headers: { ...goServed().headers, vary: 'Authorization, Cookie' },
    };
    // A signed-out request: PublicEndpoint first writes its public arm, the Go answer then wins.
    const got = await call();
    expect(got.header('cache-control')).toBe('private, no-store');
    expect(got.header('vary')).toBe('Authorization, Cookie');
  });

  /** What the Go service was asked, but the per-connection header. */
  const asked = (x: Seen) => {
    const { connection: _c, ...headers } = x.headers;
    return { method: x.method, url: x.url, headers };
  };

  // Every call carrying a credential is forwarded without it ("Node checks, Go serves", extended to
  // non-block credentials): the deleted handler never used one, and the body was the anonymous one.
  it.each([
    ['an API key', { authorization: 'Bearer k-models-read' }, ''],
    ['a malformed bearer', { authorization: 'Bearer a b c' }, ''],
    ['a scheme other than Bearer', { authorization: 'Basic eDp5' }, ''],
    ['an empty Authorization line', { authorization: '' }, ''],
    ['a ?token= key', {}, 'token=k-query'],
    ['a key in both forms', { authorization: 'Bearer k-models-read' }, 'token=k-query'],
  ] as const)(
    '%s: forwarded with no credential, byte-identical to the anonymous request',
    async (_name, headers, token) => {
      go.answer = goServed();
      const credentialed = await call({
        headers: { ...headers, origin: 'https://site.example' },
        query: token ? `nsfw=true&${token}` : 'nsfw=true',
      });
      const anonymous = await call({ query: 'nsfw=true' });
      expect(credentialed.status).toBe(200);
      expect(go.seen).toHaveLength(2);
      expect(go.seen[0].url).toBe('/api/v1/models/42?nsfw=true');
      expect(go.seen[0].headers.authorization).toBeUndefined();
      expect(go.seen[0].headers.origin).toBeUndefined();
      expect(asked(go.seen[0])).toEqual(asked(go.seen[1]));
      expect(anonymous.status).toBe(200);
    }
  );

  it("a credentialed call keeps PublicEndpoint's credentialed Vary over the Go answer's; Cache-Control is the Go answer's", async () => {
    go.answer = goServed(); // Vary: Authorization, Cache-Control: private, no-store
    const got = await call({ headers: { authorization: 'Bearer k-models-read' } });
    expect(got.header('vary')).toBe('Authorization, Cookie');
    expect(got.header('cache-control')).toBe('private, no-store');
  });

  it('control: an anonymous call gets the public arm, the Go answer as it came', async () => {
    go.answer = goServed();
    const got = await call();
    expect(got.header('vary')).toBe('Authorization');
    expect(got.header('cache-control')).toBe('private, no-store');
    expect(go.seen[0].url).toBe('/api/v1/models/42');
  });

  it('control: an Origin on an uncredentialed call is forwarded (the Go route decides its CORS)', async () => {
    go.answer = goServed();
    await call({ headers: { origin: 'https://site.example' } });
    expect(go.seen[0].headers.origin).toBe('https://site.example');
  });

  it("keeps the Go service's own not-found 404 (answered under its own conditions)", async () => {
    const body = '{"error":"No model with id 42"}';
    go.answer = {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8', 'x-feed-go-served': 'go' },
      body,
    };
    const got = await call();
    expect(got.status).toBe(404);
    expect(got.body).toBe(body);
  });

  it("keeps the Go service's hand-back-off 503 a 503 with its reason, never a 404", async () => {
    // A not-found the Go service does not decide (v1-models-not-found) is its 503, not Node's 404.
    go.answer = goHandBackOff('v1-models-not-found');
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.header('x-feed-go-handback-reason')).toBe('v1-models-not-found');
    expect(got.header('retry-after')).toBe('2');
    expect(got.body).toBe(UNAVAILABLE);
  });

  it('answers its own 503 for a 404 without x-feed-go-served (a release without the route)', async () => {
    go.answer = {
      status: 404,
      headers: { 'content-type': 'text/plain' },
      body: '404 page not found',
    };
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.header('cache-control')).toBe('no-store');
    expect(got.header('retry-after')).toBe('2');
    expect(got.body).toBe(UNAVAILABLE);
    expect(go.seen).toHaveLength(1);
  });

  it('answers its own 503, sending nothing, with FEED_GO_PUBLIC_URL unset', async () => {
    delete process.env.FEED_GO_PUBLIC_URL;
    resetFeedGoForwarderForTests();
    go.answer = goServed();
    const got = await call();
    expect(got.status).toBe(503);
    expect(got.body).toBe(UNAVAILABLE);
    expect(go.seen).toEqual([]);
  });

  it.each([
    ['not a number', 'abc'],
    ['zero', '0'],
    ['past int4 (was a raw 500 through the database)', '853267723675816615'],
    ['not an integer', '1.5'],
  ])('Node still answers a malformed id (%s) with its 400, forwarding nothing', async (_n, id) => {
    go.answer = goServed();
    const got = await call({ id });
    expect(got.status).toBe(400);
    const body = JSON.parse(got.body) as { error: string };
    expect(typeof body.error).toBe('string');
    expect(body.error).toMatch(/→ at id/);
    expect(go.seen).toEqual([]);
  });

  it('a valid id at the int4 bound is forwarded (the 400 does not over-reach)', async () => {
    go.answer = goServed();
    const got = await call({ id: '2147483647' });
    expect(got.status).toBe(200);
    expect(go.seen.map((s) => s.url)).toEqual(['/api/v1/models/2147483647']);
  });

  it('Node still answers the CORS preflight itself, forwarding nothing', async () => {
    go.answer = goServed();
    const got = await call({ method: 'OPTIONS' });
    expect(got.status).toBe(200);
    expect(got.header('access-control-allow-origin')).toBe('*');
    expect(got.header('access-control-allow-methods')).toBe('GET');
    expect(go.seen).toEqual([]);
  });
});
