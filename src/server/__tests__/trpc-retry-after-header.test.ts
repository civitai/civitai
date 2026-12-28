import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NextApiHandler, NextApiRequest, NextApiResponse } from 'next';
import { TRPCError } from '@trpc/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `Retry-After` reaches HTTP clients from the route's `responseMeta`. Driven over a real socket
 * through the real route and adapter, as `trpc-client-config-headers.test.ts` is, so the test
 * sees the header the client sees, not what `retryAfterHeader` returns.
 */

// The caller rate limit cases below sign the caller in as an API key (key 977 of user 41) and set
// the `trpc-caller-rate-limit` variant; everything else runs signed out, which that limit skips.
// `~/env/other` is production-like for them: the limit exempts dev/test/preview.
const { caller, variant } = vi.hoisted(() => ({
  caller: { signedIn: false },
  variant: { key: 'log' },
}));
vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isDev: false,
  isTest: false,
  isPreview: false,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getFliptVariantDetailSync: (flag: string) =>
    flag === 'trpc-caller-rate-limit'
      ? { match: true, variantKey: variant.key, segmentKeys: [] }
      : null,
}));
vi.mock('@civitai/next-axiom', () => ({ withAxiom: (fn: unknown) => fn }));
vi.mock('~/server/createContext', () => ({
  createContext: ({ req, res }: { req: NextApiRequest; res: NextApiResponse }) => ({
    req,
    res,
    user: undefined,
    ...(caller.signedIn
      ? {
          user: { id: 41 },
          apiKeyId: 977,
          apiKeyType: 'User',
          subject: { type: 'apiKey', id: 977 },
        }
      : {}),
    acceptableOrigin: true,
    features: { canViewNsfw: false },
    tokenScope: TokenScope.Full,
    cache: { edgeTTL: 0, browserTTL: 0, staleWhileRevalidate: 0, canCache: false, skip: false },
  }),
}));
vi.mock('~/server/routers', async () => {
  const { router, publicProcedure } = await import('~/server/trpc');
  const { throwRateLimited } = await import('~/server/utils/rate-limit-error');
  return {
    appRouter: router({
      limited: publicProcedure.query(() =>
        throwRateLimited(
          { retryAfterSeconds: 900, retryAt: new Date(Date.now() + 900_000).toISOString() },
          'Slow down.'
        )
      ),
      bare: publicProcedure.query(() => {
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'No.' });
      }),
      ok: publicProcedure.query(() => ({ ok: true })),
      image: router({
        get: publicProcedure.query(() => ({ image: true })),
        getDetail: publicProcedure.query(() => ({ detail: true })),
      }),
    }),
  };
});

const { redisMock } = await import('~/__tests__/mocks/redis.mock');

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

async function call(path: string) {
  const res = await fetch(`${baseUrl}/api/trpc/${path}`);
  return Object.assign(res, { body_: await res.text() });
}

const batchInput = `batch=1&input=${encodeURIComponent('{}')}`;

describe('Retry-After on a rate-limited tRPC response', () => {
  it('is set to retryAfterSeconds on a single refused call', async () => {
    const res = await call('limited');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('900');
  });

  it('is set on a batch of one refused call', async () => {
    const res = await call(`limited?${batchInput}`);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('900');
  });

  it('is absent on a batch of two, where calls share one set of headers', async () => {
    const res = await call(`limited,ok?${batchInput}`);
    expect(res.status).toBe(207);
    expect(res.body_).toContain('TOO_MANY_REQUESTS');
    expect(res.body_).toContain('"ok":true');
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('is absent on a 429 with no retry metadata', async () => {
    const res = await call('bare');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBeNull();
  });
});

describe('the caller rate limit on the tRPC route', () => {
  const store = new Map<string, number>();
  let seed: (key: string) => number = () => 0;
  const evalMock = redisMock.redis.eval;

  beforeEach(() => {
    caller.signedIn = true;
    variant.key = 'log';
    store.clear();
    seed = () => 0;
    evalMock.mockReset();
    evalMock.mockImplementation((async (_script: string, { keys }: { keys: string[] }) =>
      keys.map((key) => {
        const count = (store.get(key) ?? seed(key)) + 1;
        store.set(key, count);
        return count;
      })) as never);
  });
  afterEach(() => {
    caller.signedIn = false;
  });

  const countOf = (fragment: string) =>
    [...store.entries()].filter(([k]) => k.includes(fragment)).reduce((sum, [, c]) => sum + c, 0);

  it('counts each procedure of a batch in the key and account buckets', async () => {
    const res = await call(`image.get,image.getDetail?${batchInput}`);
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(evalMock).toHaveBeenCalledTimes(2));
    expect(countOf('{u:41}:key:977:image_detail:60:')).toBe(2);
    expect(countOf('{u:41}:key:977:general:60:')).toBe(2);
    expect(countOf('{u:41}:account:image_detail:60:')).toBe(2);
  });

  it('log-only: a batch over the limit is still answered', async () => {
    seed = (key) => (key.includes(':key:977:image_detail:60:') ? 600 : 0);
    const res = await call(`image.get,image.getDetail?${batchInput}`);
    expect(res.status).toBe(200);
    expect(res.body_).toContain('"image":true');
    expect(res.headers.get('retry-after')).toBeNull();
  });

  it('enforced: a batch whose calls are all over answers 429 with Retry-After', async () => {
    variant.key = 'enforce';
    seed = (key) => (key.includes(':key:977:image_detail:10:') ? 150 : 0);
    const res = await call(`image.get,image.getDetail?${batchInput}`);
    expect(res.status).toBe(429);
    expect(res.body_).toContain('TOO_MANY_REQUESTS');
    expect(res.body_).not.toContain('"image":true');
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(10);
  });

  it('flag off: nothing is counted', async () => {
    variant.key = 'off';
    const res = await call(`image.get,image.getDetail?${batchInput}`);
    expect(res.status).toBe(200);
    expect(evalMock).not.toHaveBeenCalled();
  });
});
