import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The `via` label through the real `publicProcedure` chain (the histogram switch on): what
 * `recordProcedureDuration` passes to `civitai_app_trpc_procedure_duration_seconds` for
 * image.getInfinite by request shape, and the constant `-` on every other path. The classifier's
 * own cases are in `prom/__tests__/trpc-procedure-via.test.ts`; this pins the wiring.
 */
vi.hoisted(() => {
  process.env.TRPC_PROCEDURE_METRICS = 'true';
});

import { trpcProcedureDuration } from '~/server/prom/client';
import { publicProcedure, router } from '~/server/trpc';

const appRouter = router({
  image: router({
    getInfinite: publicProcedure.query(() => 1),
    get: publicProcedure.query(() => 1),
  }),
});

const BATCH_URL = '/api/trpc/image.getInfinite,image.get?batch=1&input=%7B%7D';
const UNBATCHED_URL = '/api/trpc/image.getInfinite?input=%7B%7D';

type Req = { method?: string; url?: string; headers: Record<string, string> };

async function labelsOf(
  procedure: 'getInfinite' | 'get',
  req: Req,
  cache: unknown = { edgeTTL: 0 }
) {
  vi.mocked(trpcProcedureDuration.observe).mockClear();
  await appRouter
    .createCaller({
      user: undefined,
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      apiKeyId: null,
      req,
      res: { setHeader: () => undefined },
      cache,
      features: {},
      track: { action: vi.fn(() => Promise.resolve(true)) },
    } as never)
    .image[procedure]()
    .catch(() => undefined);
  expect(trpcProcedureDuration.observe).toHaveBeenCalledTimes(1);
  return vi.mocked(trpcProcedureDuration.observe).mock.calls[0][0];
}

const headers = { host: 'civitai.com' };

describe('recordProcedureDuration: the via label', () => {
  beforeEach(() => {
    vi.mocked(trpcProcedureDuration.observe).mockClear();
  });

  it.each([
    ['a batched GET', { method: 'GET', url: BATCH_URL, headers }, 'batch'],
    ['an unbatched GET', { method: 'GET', url: UNBATCHED_URL, headers }, 'unbatched-get'],
    ['an unbatched POST', { method: 'POST', url: '/api/trpc/image.getInfinite', headers }, 'post'],
    [
      'a hand-back',
      {
        method: 'GET',
        url: UNBATCHED_URL,
        headers: { ...headers, 'x-feed-go-handed-back': '1' },
      },
      'forwarded-handback',
    ],
  ] as const)('labels %s to image.getInfinite', async (_name, req, via) => {
    expect(await labelsOf('getInfinite', { ...req, headers: { ...req.headers } })).toEqual({
      path: 'image.getInfinite',
      via,
    });
  });

  it('labels an in-process server-side call to image.getInfinite as ssr', async () => {
    expect(await labelsOf('getInfinite', { headers }, null)).toEqual({
      path: 'image.getInfinite',
      via: 'ssr',
    });
  });

  it('labels every shape of a call to another path with the constant -', async () => {
    const shapes: Req[] = [
      { method: 'GET', url: BATCH_URL, headers },
      { method: 'GET', url: '/api/trpc/image.get?input=%7B%7D', headers },
      { method: 'POST', url: '/api/trpc/image.get', headers },
      { method: 'GET', url: BATCH_URL, headers: { ...headers, 'x-feed-go-handed-back': '1' } },
    ];
    for (const req of shapes) {
      expect(await labelsOf('get', req)).toEqual({ path: 'image.get', via: '-' });
    }
    expect(await labelsOf('get', { headers }, null)).toEqual({ path: 'image.get', via: '-' });
  });
});
