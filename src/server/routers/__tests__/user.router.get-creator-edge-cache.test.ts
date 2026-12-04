import { beforeEach, describe, expect, it, vi } from 'vitest';

// `edgeCacheIt` returns early when `!isProd`, so the TTL-assigning block only runs with this
// mocked true. Same shape as leaderboard.router.edge-cache-chain.test.ts.
vi.mock('~/env/other', () => ({
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));

// `~/env/client` validates its schema at module load and throws on a miss; the router's import
// graph reaches it. Pinned here as in leaderboard.router.edge-cache-chain.test.ts.
vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    NEXT_PUBLIC_CIVITAI_LINK: 'http://localhost:3000',
  },
  formatErrors: () => [],
}));

// The chain ends with the real handler (getUserCreatorHandler); only the service read it makes is
// stubbed, so the chain completes without a database or a cache.
import type * as UserService from '~/server/services/user.service';

const { getUserCreator } = vi.hoisted(() => ({ getUserCreator: vi.fn() }));

vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  getUserCreator,
}));

import { userRouter } from '~/server/routers/user.router';
import { buildTrpcCacheHeaders } from '~/server/trpc/edge-cache-headers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * `user.getCreator`'s middleware chain, run in order, and the response headers `responseMeta`
 * builds from the ROOT context once it is done (buildTrpcCacheHeaders, the real header logic).
 *
 * The handler returns the moderator-only fields (`excludeFromLeaderboards`,
 * `excludeFromEventPoints`) as they are to a moderator and masked to everyone else, while
 * `edgeCacheIt` caches per URL and the URL does not carry the caller. So a moderator's answer
 * must never be shared-cached: no public Cache-Control, no Cache-Tag. Everyone else's answer is
 * the same for every caller and keeps its public TTL and its tags.
 */
type Ctx = {
  user?: { id: number; isModerator?: boolean };
  acceptableOrigin: boolean;
  tokenScope: bigint;
  cache: {
    browserTTL: number;
    edgeTTL: number;
    staleWhileRevalidate: number;
    canCache: boolean;
    skip: boolean;
    tags?: string[];
  };
  features: Record<string, boolean>;
};

type Middleware = (opts: {
  input?: unknown;
  ctx: Ctx;
  next: (opts?: { ctx?: Partial<Ctx> }) => unknown;
  path: string;
  getRawInput: () => Promise<unknown>;
  type: string;
}) => Promise<unknown>;

/** What `createContext` builds for each caller shape (src/server/createContext.ts). */
const PROD_DEFAULTS = {
  anonymous: { browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30 },
  authenticated: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0 },
};

/** `edgeCacheIt({ ttl: CacheTTL.sm })`'s edge TTL when it caches. */
const EDGE_TTL_WHEN_CACHED = 180;

const middlewares = (
  userRouter as unknown as {
    _def: { procedures: Record<string, { _def: { middlewares: Middleware[] } }> };
  }
)._def.procedures.getCreator._def.middlewares;

/** Runs the whole chain with tRPC's context merge, `{ ...opts.ctx, ...nextOpts.ctx }`. */
async function runChain(user: Ctx['user'] | undefined, input: Record<string, unknown>) {
  const root: Ctx = {
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    cache: {
      ...(user ? PROD_DEFAULTS.authenticated : PROD_DEFAULTS.anonymous),
      canCache: true,
      skip: false,
    },
    features: {},
  };
  let i = 0;
  const step = async (ctx: Ctx): Promise<unknown> => {
    if (i >= middlewares.length) return { ok: true, data: undefined, marker: undefined, ctx };
    const mw = middlewares[i++];
    return mw({
      input,
      ctx,
      path: 'user.getCreator',
      getRawInput: async () => input,
      type: 'query',
      next: (nextOpts?: { ctx?: Partial<Ctx> }) =>
        step(nextOpts?.ctx ? ({ ...ctx, ...nextOpts.ctx } as Ctx) : ctx),
    });
  };
  const result = (await step(root)) as { ok?: boolean; data?: Record<string, unknown> };
  const { headers } = buildTrpcCacheHeaders({
    cache: root.cache,
    type: 'query',
    errorCount: 0,
    paths: ['user.getCreator'],
  });
  return { root, result, headers };
}

beforeEach(() => {
  vi.clearAllMocks();
  // A fresh object per call: the handler masks the fields in place.
  getUserCreator.mockImplementation(async () => ({
    id: 101,
    username: 'creator101',
    excludeFromLeaderboards: true,
    excludeFromEventPoints: true,
  }));
});

describe('user.getCreator: a moderator-only answer is never shared-cached', () => {
  it.each([
    ['by id', { id: 101, authed: true }],
    ['by username', { username: 'creator101', authed: true }],
  ])('moderator %s: unmasked body, no public Cache-Control, no Cache-Tag', async (_l, input) => {
    const { result, headers, root } = await runChain({ id: 9, isModerator: true }, input);

    // The body really is the moderator-only one (positive control on what is at stake).
    expect(result.ok).toBe(true);
    expect(result.data?.excludeFromLeaderboards).toBe(true);
    expect(result.data?.excludeFromEventPoints).toBe(true);
    expect(headers['Cache-Control'] ?? '').not.toMatch(/public|s-maxage/);
    expect(headers['Cache-Tag']).toBeUndefined();
    expect(root.cache.edgeTTL).toBe(0);
    expect(root.cache.tags).toBeUndefined();
  });

  it('signed-in non-moderator: masked body, keeps the public TTL and the tags', async () => {
    const { result, headers } = await runChain({ id: 7, isModerator: false }, { id: 101 });

    expect(result.data?.excludeFromLeaderboards).toBe(false);
    expect(result.data?.excludeFromEventPoints).toBe(false);
    expect(headers['Cache-Control']).toBe(
      `public, max-age=60, s-maxage=${EDGE_TTL_WHEN_CACHED}, stale-while-revalidate=30`
    );
    expect(headers['Cache-Tag']).toBe('user-creator-101');
  });

  it('signed out: masked body, keeps the public TTL and the tags', async () => {
    const { result, headers } = await runChain(undefined, { username: 'creator101' });

    expect(result.data?.excludeFromLeaderboards).toBe(false);
    expect(headers['Cache-Control']).toBe(
      `public, max-age=60, s-maxage=${EDGE_TTL_WHEN_CACHED}, stale-while-revalidate=30`
    );
    expect(headers['Cache-Tag']).toBe('user-creator-creator101');
  });
});
