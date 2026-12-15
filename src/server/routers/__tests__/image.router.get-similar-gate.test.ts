import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { OnboardingSteps } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// The image page's Similar tab is behind the sidebar flag and, until the search owner signs off on
// its load, moderators only. Both refusals come before any read: the search's first act is a
// database read, so no read means the refusal came first.

const h = vi.hoisted(() => ({
  /** The images Postgres holds, as the feed query returns them. */
  images: [] as { id: number }[],
}));

// The feed's pool, which hydrates the search's candidates: it answers the image feed query with the
// held images among the ids it was asked for.
vi.mock('~/server/db/pgDb', () => {
  const pool = {
    connect: async () => ({
      query: async (q: string | { values: unknown[] }) => {
        if (typeof q === 'string') return { rows: [] };
        const ids = q.values.find(
          (v): v is number[] => Array.isArray(v) && v.every((x) => typeof x === 'number')
        );
        return { rows: h.images.filter((image) => ids?.includes(image.id)) };
      },
      release: () => undefined,
    }),
  };
  return { pgDbRead: pool, pgDbReadLong: pool, pgDbWrite: pool };
});

const { imageRouter } = await import('~/server/routers/image.router');
const { createCallerFactory } = await import('~/server/trpc');
const createCaller = createCallerFactory(imageRouter);

const USER = { id: 31, onboarding: OnboardingSteps.Buzz, bannedAt: null, muted: false };

function ctx(over: { isModerator?: boolean; flag?: boolean } = {}) {
  return {
    user: { ...USER, isModerator: over.isModerator ?? false },
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    // The guard reads the request's own flags.
    features: { trpcFlagGuardPerRequest: true, imageDetailSidebarV2: over.flag ?? true },
    track: { action: async () => undefined },
    ip: '127.0.0.1',
    cache: {},
    req: { headers: {} },
    res: undefined,
  } as never;
}

const similar = (c: ReturnType<typeof createCaller>) => c.getSimilar({ imageId: 7 });
const reads = () =>
  dbMock.dbRead.$queryRaw.mock.calls.length + dbMock.dbRead.image.findMany.mock.calls.length;

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockClear();
  dbMock.dbRead.image.findMany.mockClear();
});

describe('image.getSimilar gate', () => {
  it('refuses while the sidebar flag is off, even for a moderator', async () => {
    await expect(
      similar(createCaller(ctx({ flag: false, isModerator: true })))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(reads()).toBe(0);
  });

  it('refuses a viewer who is not a moderator, with the flag on', async () => {
    await expect(similar(createCaller(ctx({ isModerator: false })))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(reads()).toBe(0);
  });
});

describe('image.getSimilar for a moderator with the flag on', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    installFakeCacheRedis();
    setEnv({ SEARCH_SERVICE_URL: 'http://search.test' });
    fetchMock.mockReset().mockResolvedValue(
      new Response(JSON.stringify({ result: { points: [{ id: 102 }, { id: 101 }] } }), {
        status: 200,
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    // Every image's metrics are cached (as none), so hydration reads no ClickHouse.
    redisMock.redis.hGetAll.mockResolvedValue({ notFound: '1' } as never);
    h.images = [7, 101, 102].map((id) => ({
      id,
      userId: 50,
      nsfwLevel: 1,
      type: 'image',
      postId: 1,
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("returns the search's images, in its order", async () => {
    const items = await similar(createCaller(ctx({ isModerator: true })));
    expect(items.map((item) => item.id)).toEqual([102, 101]);
  });
});
