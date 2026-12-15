import { EventEmitter } from 'events';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FeatureFlagsService from '~/server/services/feature-flags.service';
import { constants } from '~/server/common/constants';
import { NsfwLevel, OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * A banned cookie session is no viewer to a public tRPC procedure: it gets the signed-out answer.
 * The ban still reaches the auth middleware, which refuses it with the banned message and lets it
 * reach the site appeal form. Driven through the real `createContext` and the real SSR prefetch
 * context, with the session resolver stubbed.
 */

const state = vi.hoisted(() => ({ session: null as null | { user: Record<string, unknown> } }));

vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: vi.fn(async () => state.session),
}));
// The appeal form's flag stands in for a rollout segmented by user: on only for a signed-in one.
// `trpcFlagGuardPerRequest` picks where the flag guard reads it: the context's own flags (on), or a
// fresh evaluation against the context's current `user` (off).
const guard = vi.hoisted(() => ({ perRequest: true, nsfwDomain: false }));
const flagsFor = (user: unknown) =>
  ({
    trpcFlagGuardPerRequest: guard.perRequest,
    ...(guard.nsfwDomain ? { canViewNsfw: true } : {}),
    ...(user ? { siteAppealForm: true } : {}),
    // Stands in for a moderator-only flag.
    ...((user as { isModerator?: boolean } | undefined)?.isModerator ? { adminTags: true } : {}),
  } as never);
vi.mock('~/server/services/feature-flags.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FeatureFlagsService>()),
  getFeatureFlagsLazy: vi.fn(({ user }: { user?: unknown }) => flagsFor(user)),
  getFeatureFlags: vi.fn(({ user }: { user?: unknown }) => flagsFor(user)),
  getFeatureFlagsAsync: vi.fn(async ({ user }: { user?: unknown }) => flagsFor(user)),
}));
vi.mock('~/server/routers', async () => {
  const { publicProcedure, protectedProcedure, restrictedAccountAppealProcedure, router } =
    await import('~/server/trpc');
  return {
    appRouter: router({
      viewer: publicProcedure.query(({ ctx }) => ctx.user?.id ?? 'anonymous'),
      account: protectedProcedure.query(({ ctx }) => ctx.user.id),
      appealState: restrictedAccountAppealProcedure.query(({ ctx }) => ctx.user.id),
      moderates: publicProcedure
        .meta({ requiredScope: TokenScope.MediaRead })
        .query(({ ctx }) => !!ctx.user?.isModerator),
      levels: publicProcedure
        .meta({ requiredScope: TokenScope.MediaRead })
        .input((value) => value as { browsingLevel?: number })
        .query(({ input }) => input.browsingLevel),
    }),
  };
});

const { createContext } = await import('~/server/createContext');
const { createCallerFactory } = await import('~/server/trpc');
const { appRouter } = await import('~/server/routers');
const { getServerProxySSGHelpers, createServerSideProps } = await import(
  '~/server/utils/server-side-helpers'
);
const { createPlannerCaller } = await import('~/server/utils/planner-endpoint');

const call = createCallerFactory(appRouter as never) as unknown as (ctx: unknown) => {
  viewer: () => Promise<number | 'anonymous'>;
  account: () => Promise<number>;
  appealState: () => Promise<number>;
  moderates: () => Promise<boolean>;
  levels: (input: { browsingLevel?: number }) => Promise<number | undefined>;
};

const ACTIVE = {
  id: 41,
  onboarding: OnboardingSteps.Buzz,
  emailVerified: new Date('2026-01-01'),
  bannedAt: null,
  deletedAt: null,
  muted: false,
};
const BANNED = { ...ACTIVE, id: 42, bannedAt: new Date('2026-10-01') };

function request(context?: Record<string, unknown>) {
  const req = {
    headers: { host: 'civitai.com', cookie: 'civ-token=x' },
    url: '/api/trpc/viewer',
    query: {},
    cookies: {},
    ...(context ? { context } : {}),
  } as unknown as NextApiRequest;
  const res = Object.assign(new EventEmitter(), {
    writableEnded: false,
    setHeader: vi.fn(),
    getHeader: vi.fn(),
  }) as unknown as NextApiResponse;
  return { req, res };
}

async function apiCaller(user: Record<string, unknown>) {
  state.session = { user };
  const ctx = await createContext(request());
  return { ctx, caller: call(ctx) };
}

beforeEach(() => {
  state.session = null;
  guard.perRequest = true;
  guard.nsfwDomain = false;
});

describe('tRPC over a cookie session', () => {
  it('answers a public procedure for a banned session as for a signed-out visitor', async () => {
    const { caller } = await apiCaller(BANNED);
    await expect(caller.viewer()).resolves.toBe('anonymous');
  });

  it('still personalizes a public procedure for an active user', async () => {
    const { caller } = await apiCaller(ACTIVE);
    await expect(caller.viewer()).resolves.toBe(ACTIVE.id);
  });

  it('refuses a banned session on a protected procedure with the banned message', async () => {
    const { caller } = await apiCaller(BANNED);
    await expect(caller.account()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'You cannot perform this action because your account has been banned',
    });
  });

  // The appeal form's procedures are flag-gated, so the context's flags come from the full session:
  // a banned account evaluated as signed-out would lose the form it is meant to use.
  it.each([
    ['from the context', true],
    ['evaluated per call', false],
  ])(
    'lets a banned session past the site appeal form flag gate, flags read %s',
    async (_, perRequest) => {
      guard.perRequest = perRequest;
      const { caller } = await apiCaller(BANNED);
      await expect(caller.appealState()).resolves.toBe(BANNED.id);
    }
  );

  // A banned session still reads its own appeal state, so its responses must stay out of the
  // shared cache, as any signed-in session's do.
  it('keeps a banned session out of the edge cache', async () => {
    const { ctx } = await apiCaller(BANNED);
    expect(ctx.cache?.edgeTTL).toBe(0);
  });
});

describe('SSR prefetch over a cookie session', () => {
  const ssgFor = (user: Record<string, unknown>) =>
    getServerProxySSGHelpers(
      request() as never,
      { user } as never,
      flagsFor(user)
    ) as unknown as Promise<{
      viewer: { fetch: () => Promise<unknown> };
      appealState: { fetch: () => Promise<unknown> };
    }>;

  it('prefetches the anonymous answer for a banned session, and the appeal state still loads', async () => {
    const ssg = await ssgFor(BANNED);
    await expect(ssg.viewer.fetch()).resolves.toBe('anonymous');
    await expect(ssg.appealState.fetch()).resolves.toBe(BANNED.id);
  });

  it('still prefetches the personalized answer for an active user', async () => {
    const ssg = await ssgFor(ACTIVE);
    await expect(ssg.viewer.fetch()).resolves.toBe(ACTIVE.id);
  });
});

// A moderator on an API key that is not full-scope reads as its user, on tRPC and in the SSR
// prefetch, with the flags evaluated for that user. No account is excepted on these builders.
const MOD = { ...ACTIVE, id: 43, isModerator: true };
const SYSTEM_MOD = { ...ACTIVE, id: constants.system.user.id, isModerator: true };
const scopedKey = {
  tokenScope: TokenScope.MediaRead,
  apiKeyId: 7,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 7 },
};
const readOnlyKey = {
  tokenScope: TokenScope.MediaRead | TokenScope.UserRead,
  apiKeyId: 9,
  apiKeyType: 'User',
  subject: { type: 'apiKey', id: 9 },
};

describe.each([
  ['a moderator on a scoped API key', MOD, scopedKey],
  ['the system account on a read-only API key', SYSTEM_MOD, readOnlyKey],
])('%s', (_label, MOD, scopedKey) => {
  it('has no moderator rights or moderator-only flags on tRPC; a session keeps both', async () => {
    state.session = { user: MOD };
    const scoped = await createContext(request(scopedKey));
    await expect(call(scoped).moderates()).resolves.toBe(false);
    expect(scoped.features).not.toHaveProperty('adminTags');

    const cookie = await createContext(request());
    await expect(call(cookie).moderates()).resolves.toBe(true);
    expect(cookie.features).toHaveProperty('adminTags', true);
  });

  it('has the Blocked level stripped from its request on tRPC; a session keeps it', async () => {
    // A domain that caps nothing, so only the Blocked strip can change the level.
    guard.nsfwDomain = true;
    const requested = { browsingLevel: NsfwLevel.PG | NsfwLevel.Blocked };
    state.session = { user: MOD };
    const scoped = await createContext(request(scopedKey));
    await expect(call(scoped).levels({ ...requested })).resolves.toBe(NsfwLevel.PG);

    const cookie = await createContext(request());
    await expect(call(cookie).levels({ ...requested })).resolves.toBe(requested.browsingLevel);
  });

  it('has no moderator rights in the SSR prefetch; a session keeps them', async () => {
    const ssgFor = (context?: Record<string, unknown>) =>
      getServerProxySSGHelpers(
        request(context) as never,
        { user: MOD } as never,
        flagsFor(MOD)
      ) as unknown as Promise<{ moderates: { fetch: () => Promise<boolean> } }>;
    await expect((await ssgFor(scopedKey)).moderates.fetch()).resolves.toBe(false);
    await expect((await ssgFor()).moderates.fetch()).resolves.toBe(true);
  });

  it('has no moderator rights through the REST planner caller; a session keeps them', async () => {
    const plannerFor = (context?: Record<string, unknown>) => {
      const { req, res } = request(context);
      return createPlannerCaller(req, res, MOD as never) as unknown as {
        moderates: () => Promise<boolean>;
      };
    };
    await expect(plannerFor(scopedKey).moderates()).resolves.toBe(false);
    await expect(plannerFor().moderates()).resolves.toBe(true);
  });

  it("evaluates a page's flags for that user; a session keeps moderator-only ones", async () => {
    const page = createServerSideProps({
      useSession: true,
      useSSG: true,
      resolver: async ({ features }) => ({ props: { adminTags: !!features?.adminTags } }),
    });
    const visit = async (context?: Record<string, unknown>) => {
      state.session = { user: MOD };
      const { req, res } = request(context);
      Object.assign(req, { url: '/models', session: { user: MOD } });
      if (context) req.headers.authorization = 'Bearer key';
      const result = (await page({ req, res, query: {}, resolvedUrl: '/models' } as never)) as {
        props?: { adminTags?: boolean };
      };
      return result.props?.adminTags;
    };
    expect(await visit(scopedKey)).toBe(false);
    expect(await visit()).toBe(true);
  });

  it('the image page-data route evaluates its flags for that user; a session keeps moderator rights', async () => {
    const { default: pageData } = await import('~/pages/api/page-data/images/[imageId]');
    const { getFeatureFlagsAsync } = await import('~/server/services/feature-flags.service');
    // Flags off for everyone: the route answers 404 straight after evaluating them.
    guard.perRequest = true;
    const flaggedAs = async (context?: Record<string, unknown>) => {
      state.session = { user: MOD };
      vi.mocked(getFeatureFlagsAsync).mockClear();
      const { req, res } = request(context);
      Object.assign(req, { method: 'GET', query: { imageId: '1' } });
      Object.assign(res, { status: vi.fn(() => res), json: vi.fn(() => res) });
      await pageData(req, res);
      const [args] = vi.mocked(getFeatureFlagsAsync).mock.calls[0] as unknown as [
        { user?: { isModerator?: boolean } }
      ];
      return args.user?.isModerator;
    };
    expect(await flaggedAs(scopedKey)).toBe(false);
    expect(await flaggedAs()).toBe(true);
  });

  it('the model page-data route evaluates its flags for that user; a session keeps moderator rights', async () => {
    const { default: pageData } = await import('~/pages/api/page-data/models/[id]/[[...slug]]');
    const { getFeatureFlagsAsync } = await import('~/server/services/feature-flags.service');
    const flaggedAs = async (context?: Record<string, unknown>) => {
      state.session = { user: MOD };
      vi.mocked(getFeatureFlagsAsync).mockClear();
      const { req, res } = request(context);
      Object.assign(req, { method: 'GET', query: { id: '1' } });
      Object.assign(res, { status: vi.fn(() => res), json: vi.fn(() => res) });
      await pageData(req, res);
      const [args] = vi.mocked(getFeatureFlagsAsync).mock.calls[0] as unknown as [
        { user?: { isModerator?: boolean } }
      ];
      return args.user?.isModerator;
    };
    expect(await flaggedAs(scopedKey)).toBe(false);
    expect(await flaggedAs()).toBe(true);
  });

  it('a banned one keeps no moderator rights behind the appeal procedures', async () => {
    state.session = { user: { ...MOD, bannedAt: new Date('2026-10-01') } };
    const ctx = await createContext(request(scopedKey));
    expect(ctx.user).toBeUndefined();
    expect(ctx.bannedUser?.isModerator).toBe(false);
  });
});
