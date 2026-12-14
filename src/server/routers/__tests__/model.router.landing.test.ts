import { describe, expect, it, vi } from 'vitest';

// `edgeCacheIt` returns early when `!isProd`, so the TTL-assigning block only runs with this
// mocked true. Same shape as `model.router.edge-cache-chain.test.ts`.
vi.mock('~/env/other', () => ({
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));

// Importing the real router reaches `~/env/client`, which validates at module load.
vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    NEXT_PUBLIC_CIVITAI_LINK: 'http://localhost:3000',
  },
  formatErrors: () => [],
}));

import { CacheTTL } from '~/server/common/constants';
import { modelRouter } from '~/server/routers/model.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

type User = { id: number; isModerator?: boolean; showNsfw?: boolean };

/** Every call here runs with `modelsLanding` off (`features` omits it), so none reaches a database. */
function callerFor(user: User | undefined, features: Record<string, boolean> = {}) {
  return modelRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req: { headers: { host: 'example.test' }, query: {} },
    res: { setHeader: () => undefined },
    cache: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0, canCache: true, skip: false },
    features,
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

const signedIn = { id: 5, showNsfw: true };

describe('model landing procedures with modelsLanding off', () => {
  it('getLanding answers empty', async () => {
    expect(await callerFor(undefined).getLanding({ browsingLevel: 1 })).toEqual({
      spotlight: [],
      hot: [],
    });
  });

  it('getForYouShelf answers empty', async () => {
    expect(await callerFor(signedIn).getForYouShelf({ browsingLevel: 1 })).toEqual([]);
  });

  it('getRecentShelf answers empty', async () => {
    expect(await callerFor(undefined).getRecentShelf({ ids: [1, 2], browsingLevel: 1 })).toEqual(
      []
    );
  });
});

describe('model landing input', () => {
  // Where the domain caps nothing (signed in, mature allowed) no middleware fills the level in.
  it('refuses getLanding without a browsingLevel', async () => {
    await expect(
      callerFor(signedIn, { canViewNsfw: true }).getLanding({} as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses more than twelve recent ids', async () => {
    const ids = Array.from({ length: 13 }, (_, i) => i + 1);
    await expect(
      callerFor(signedIn, { canViewNsfw: true }).getRecentShelf({ ids, browsingLevel: 1 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

/**
 * `model.getLanding`'s middleware chain run in order, reading the root context `responseMeta`
 * turns into Cache-Control. A sentinel root TTL makes "never written" visible.
 */
describe('model.getLanding edge cache', () => {
  type Ctx = Record<string, unknown> & { cache: { edgeTTL: number; skip: boolean } };
  type Middleware = (opts: {
    input: unknown;
    ctx: Ctx;
    path: string;
    type: string;
    getRawInput: () => Promise<unknown>;
    next: (opts?: { ctx?: Partial<Ctx> }) => unknown;
  }) => Promise<unknown>;

  const SENTINEL = 999;
  const middlewares = (
    modelRouter as unknown as {
      _def: { procedures: Record<string, { _def: { middlewares: Middleware[] } }> };
    }
  )._def.procedures.getLanding._def.middlewares;

  async function rootAfterChain(user?: User) {
    const root: Ctx = {
      user,
      acceptableOrigin: true,
      tokenScope: TokenScope.Full,
      req: { headers: { host: 'example.test' }, query: {} },
      features: {},
      cache: {
        browserTTL: SENTINEL,
        edgeTTL: SENTINEL,
        staleWhileRevalidate: SENTINEL,
        canCache: true,
        skip: false,
      } as Ctx['cache'],
    };
    const input = { browsingLevel: 1 };
    let i = 0;
    const step = async (ctx: Ctx): Promise<unknown> => {
      if (i >= middlewares.length) return { ok: true, data: {}, marker: undefined, ctx };
      return middlewares[i++]({
        input,
        ctx,
        path: 'model.getLanding',
        type: 'query',
        getRawInput: async () => input,
        next: (opts) => step(opts?.ctx ? ({ ...ctx, ...opts.ctx } as Ctx) : ctx),
      });
    };
    await step(root);
    return root;
  }

  it('gives a signed-in caller no edge TTL', async () => {
    expect((await rootAfterChain(signedIn)).cache.edgeTTL).toBe(0);
  });

  it('edge-caches a signed-out caller', async () => {
    expect((await rootAfterChain(undefined)).cache.edgeTTL).toBe(CacheTTL.sm);
  });
});
