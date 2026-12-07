import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The caller rate limit through the real tRPC route and adapter, over a real socket: the chain
 * `publicProcedure` builds counts each procedure of a batch, and a batch whose calls are all
 * refused answers 429 with `Retry-After`, as the client sees it.
 *
 * The caller is an API key (key 977 of user 41). The store is an in-memory stand-in for the
 * counter script. `~/env/other` is production-like: the limit exempts dev/test/preview.
 */

vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDev: false,
  isTest: false,
  isPreview: false,
}));
const { variant } = vi.hoisted(() => ({ variant: { key: 'log' } }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getFliptVariantDetailSync: (flag: string) =>
    flag === 'trpc-caller-rate-limit' ? { match: true, variantKey: variant.key, segmentKeys: [] } : null,
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/createContext', () => ({
  createContext: ({ req, res }: { req: NextApiRequest; res: NextApiResponse }) => ({
    req,
    res,
    user: { id: 41 },
    apiKeyId: 977,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 977 },
    acceptableOrigin: true,
    features: { canViewNsfw: false },
    tokenScope: TokenScope.Full,
    cache: { edgeTTL: 0, browserTTL: 0, staleWhileRevalidate: 0, canCache: false, skip: false },
  }),
}));
vi.mock('~/server/routers', async () => {
  const { router, publicProcedure } = await import('~/server/trpc');
  return {
    appRouter: router({
      image: router({
        get: publicProcedure.query(() => ({ image: true })),
        getDetail: publicProcedure.query(() => ({ detail: true })),
      }),
    }),
  };
});

const { redisMock } = await import('~/__tests__/mocks/redis.mock');

const store = new Map<string, number>();
let seed: (key: string) => number = () => 0;

let server: http.Server | undefined;
let baseUrl = '';

beforeAll(async () => {
  const route = (await import('~/pages/api/trpc/[trpc]')).default as NextApiHandler;
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    (req as unknown as NextApiRequest).query = {
      ...Object.fromEntries(url.searchParams),
      trpc: decodeURIComponent(url.pathname.replace('/api/trpc/', '')),
    };
    void route(req as unknown as NextApiRequest, res as unknown as NextApiResponse);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server?.close(() => r()));
});

beforeEach(() => {
  store.clear();
  seed = () => 0;
  variant.key = 'log';
  redisMock.redis.eval.mockReset();
  redisMock.redis.eval.mockImplementation((async (
    _script: string,
    { keys }: { keys: string[] }
  ) =>
    keys.map((key) => {
      const count = (store.get(key) ?? seed(key)) + 1;
      store.set(key, count);
      return count;
    })) as never);
});

const batch = `batch=1&input=${encodeURIComponent('{}')}`;
async function call(path: string) {
  const res = await fetch(`${baseUrl}/api/trpc/${path}`);
  return Object.assign(res, { body_: await res.text() });
}
const countOf = (fragment: string) =>
  [...store.entries()].filter(([k]) => k.includes(fragment)).reduce((sum, [, c]) => sum + c, 0);
const settle = () => vi.waitFor(() => expect(redisMock.redis.eval).toHaveBeenCalledTimes(2));

describe('the caller rate limit on the tRPC route', () => {
  it('counts each procedure of a batch in the key and account buckets', async () => {
    const res = await call(`image.get,image.getDetail?${batch}`);
    expect(res.status).toBe(200);
    await settle();
    expect(countOf('{u:41}:key:977:image_detail:60:')).toBe(2);
    expect(countOf('{u:41}:key:977:general:60:')).toBe(2);
    expect(countOf('{u:41}:account:image_detail:60:')).toBe(2);
  });

  it('log-only: a batch over the limit is still answered', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
    const res = await call(`image.get,image.getDetail?${batch}`);
    expect(res.status).toBe(200);
    expect(res.body_).toContain('"image":true');
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('enforced: a batch whose calls are all over answers 429 with Retry-After', async () => {
    variant.key = 'enforce';
    seed = (key) => (key.includes(':key:977:image_detail:10:') ? 150 : 0);
    const res = await call(`image.get,image.getDetail?${batch}`);
    expect(res.status).toBe(429);
    expect(res.body_).toContain('TOO_MANY_REQUESTS');
    expect(res.body_).not.toContain('"image":true');
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);
  });

  it('flag off: nothing is counted', async () => {
    variant.key = 'off';
    const res = await call(`image.get,image.getDetail?${batch}`);
    expect(res.status).toBe(200);
    expect(redisMock.redis.eval).not.toHaveBeenCalled();
  });
});
