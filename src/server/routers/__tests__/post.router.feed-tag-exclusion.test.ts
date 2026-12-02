import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import type * as Caches from '~/server/redis/caches';
import type * as ModelService from '~/server/services/model.service';
import type * as SystemCache from '~/server/services/system-cache';
import type * as UserPreferences from '~/server/services/user-preferences.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { PostSort } from '~/server/common/enums';
import type { BrowsingSettingsAddon } from '~/shared/constants/browsing-settings-addons';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { ApiKeyType, MetricTimeframe } from '~/shared/utils/prisma/enums';

/**
 * The post feed's images follow the viewer's hidden tags and the browsing-settings exclusions at
 * the request's level on the server, whatever the request sent: a caller that never sends them
 * (signed out, a session, an API key) gets the same filtered feed. Runs the real procedure,
 * middleware, handler, service and addon resolution over stubbed posts, images and addon rules.
 */

const CREATOR = 7;
const ANY_LEVEL_TAG = 5249; // excluded at every level
const MATURE_TAG = 5351; // excluded only at R and above
const VIEWER_HIDDEN_TAG = 42; // a tag the signed-in viewer hid

const h = vi.hoisted(() => ({
  addons: [] as unknown[],
  hiddenTagsByUser: {} as Record<number, { id: number; hidden: boolean }[]>,
  // How many post rows the query returns: the real one returns `limit + 1`.
  rows: undefined as number | undefined,
  // The SQL of the last post query.
  sql: '',
  // Extra post rows the query returns (for a post on an unpublished model version).
  extraPosts: [] as Record<string, unknown>[],
}));

const POSTS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((id) => ({
  id,
  userId: CREATOR,
  cursorId: id,
  title: null,
  publishedAt: new Date('2026-01-01T00:00:00Z'),
  modelVersionId: null,
  collectionId: null,
  nsfwLevel: NsfwLevel.PG,
}));
const image = (id: number, postId: number, over: Record<string, unknown> = {}) => ({
  id,
  postId,
  userId: CREATOR,
  nsfwLevel: NsfwLevel.PG,
  ingestion: 'Scanned',
  poi: false,
  minor: false,
  tagIds: [] as number[],
  ...over,
});
const IMAGES = [
  image(11, 1),
  image(21, 2, { tagIds: [ANY_LEVEL_TAG] }),
  image(31, 3, { tagIds: [MATURE_TAG] }),
  image(41, 4, { tagIds: [VIEWER_HIDDEN_TAG] }),
  // Its first image is excluded, its second is not: the post stays, with that one.
  image(51, 5, { tagIds: [ANY_LEVEL_TAG] }),
  image(52, 5),
  image(61, 6, { poi: true }), // poi is disabled at every level
  image(71, 7, { minor: true }), // minor is disabled at R and above
  image(81, 8, { nsfwLevel: NsfwLevel.R, minor: true }),
  image(91, 9, { nsfwLevel: NsfwLevel.Blocked }),
  image(92, 9, { nsfwLevel: 0 }), // unrated
  image(101, 10, { ingestion: 'Blocked' }), // only its creator and moderators get it
  image(111, 11), // on post 11, which is on an unpublished model version
];

vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  queryCache: () => async (query: { sql: string }) => {
    h.sql = query.sql;
    return [...POSTS.slice(0, h.rows), ...h.extraPosts].map((p) => ({ ...p }));
  },
}));
// Mocked whole: spreading the original loads post.service first, which then binds the real one.
vi.mock('~/server/services/image.service', () => ({
  // As the real query: an image of the asked level, and any rating when no level is asked.
  getImagesForPosts: vi.fn(
    async ({
      browsingLevel,
      user,
    }: {
      browsingLevel?: number;
      user?: { id: number; isModerator?: boolean };
    }) =>
      IMAGES.filter(
        (i) =>
          (!browsingLevel || (i.nsfwLevel & browsingLevel) !== 0) &&
          (i.ingestion !== 'Blocked' || !!user?.isModerator || i.userId === user?.id)
      ).map((i) => ({ ...i }))
  ),
  getImageMetricsObject: vi.fn(),
  imagesForModelVersionsCache: { bust: vi.fn() },
  queueImageSearchIndexUpdate: vi.fn(),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getBrowsingSettingAddons: vi.fn(async () => h.addons),
  getBlockedBrowsingTags: vi.fn(async () => []),
}));
vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserPreferences>()),
  getAllHiddenForUser: vi.fn(async ({ userId = -1 }: { userId?: number }) => ({
    hiddenTags: h.hiddenTagsByUser[userId] ?? [],
    hiddenImages: [],
    hiddenModels: [],
    hiddenUsers: [],
  })),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  userBasicCache: { fetch: vi.fn(async () => ({})) },
  postStatCache: { fetch: vi.fn(async () => ({})) },
  modelVersionAccessCache: { fetch: vi.fn(async () => ({ 500: { status: 'Draft' } })) },
}));
vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  getHeldGalleryLevel: vi.fn(async () => undefined),
  isModelGalleryWithheld: vi.fn(async () => false),
  getGalleryPostIds: async (selector: { postIds?: number[] | null }) => ({
    postIds: selector.postIds,
  }),
}));

const { postRouter } = await import('~/server/routers/post.router');

type Viewer = { id: number; isModerator?: boolean } | undefined;
const caller = (user: Viewer, apiKey: boolean | 'full' = false) =>
  postRouter.createCaller({
    user: user && { ...user, username: `user${user.id}`, showNsfw: true },
    acceptableOrigin: true,
    tokenScope: apiKey === true ? TokenScope.MediaRead : TokenScope.Full,
    // A personal API key's credential, as the auth layer sets it; none for a session.
    ...(apiKey ? { apiKeyId: 1, apiKeyType: ApiKeyType.User, subject: { type: 'apiKey' } } : {}),
    apiKeyId: apiKey ? 1 : null,
    req: { headers: { host: 'example.test' }, cookies: {} },
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features: { canViewNsfw: true, isGreen: false },
    track: {},
  } as never);

/** What the feed serves the caller: each listed post's image ids. Nothing is sent but the level. */
const page = (user: Viewer, browsingLevel: number, apiKey: boolean | 'full' = false, limit = 20) =>
  caller(user, apiKey).getInfinite({
    limit,
    sort: PostSort.Newest,
    period: MetricTimeframe.AllTime,
    periodMode: 'published',
    browsingLevel,
  } as never);
const feed = async (user: Viewer, browsingLevel: number, apiKey: boolean | 'full' = false) => {
  const { items } = await caller(user, apiKey).getInfinite({
    limit: 20,
    sort: PostSort.Newest,
    period: MetricTimeframe.AllTime,
    periodMode: 'published',
    browsingLevel,
  } as never);
  return Object.fromEntries(items.map((p) => [p.id, p.images.map((i) => i.id)]));
};

const VIEWER = { id: 9 };
const MATURE = NsfwLevel.PG | NsfwLevel.R | NsfwLevel.X | NsfwLevel.XXX;
const ALL = { 1: [11], 2: [21], 3: [31], 4: [41], 5: [51, 52], 6: [61], 7: [71], 8: [81] };
/** What a moderator or the creator gets: also the blocked image. */
const ALL_WITH_BLOCKED = { ...ALL, 10: [101] };

beforeEach(() => {
  h.addons = [
    {
      type: 'some',
      nsfwLevels: [NsfwLevel.PG, NsfwLevel.PG13, NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX],
      excludedTagIds: [ANY_LEVEL_TAG],
      disablePoi: true,
    },
    {
      type: 'some',
      nsfwLevels: [NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX],
      excludedTagIds: [MATURE_TAG],
      disableMinor: true,
    },
  ] satisfies BrowsingSettingsAddon[];
  h.hiddenTagsByUser = { [VIEWER.id]: [{ id: VIEWER_HIDDEN_TAG, hidden: true }] };
  h.rows = undefined;
  h.extraPosts = [];
  h.sql = '';
});

describe('post.getInfinite applies tag exclusions on the server', () => {
  it('serves every image when nothing is excluded (control)', async () => {
    h.addons = [];
    h.hiddenTagsByUser = {};
    expect(await feed(VIEWER, MATURE)).toEqual(ALL);
  });

  it('drops the every-level tag and poi for a signed-out caller, who is held to PG', async () => {
    expect(await feed(undefined, MATURE)).toEqual({ 1: [11], 3: [31], 4: [41], 5: [52], 7: [71] });
  });

  it.each([
    ['a session', false],
    ['an API key', true],
  ])(
    "drops, for %s at a mature level, the site's tags, poi and minor at that level and the viewer's hidden tag",
    async (_, apiKey) => {
      expect(await feed(VIEWER, MATURE, apiKey)).toEqual({ 1: [11], 5: [52] });
    }
  );

  it("keeps the site's mature-only tag and minor below R", async () => {
    expect(await feed(VIEWER, NsfwLevel.PG)).toEqual({ 1: [11], 3: [31], 5: [52], 7: [71] });
  });

  it("keeps every image of the creator's own posts for the creator", async () => {
    h.hiddenTagsByUser[CREATOR] = [{ id: VIEWER_HIDDEN_TAG, hidden: true }];
    expect(await feed({ id: CREATOR }, MATURE)).toEqual(ALL_WITH_BLOCKED);
  });

  it.each([
    ['a session', false, true],
    ['a full-scope key', 'full', true],
    ['a narrow-scope key', true, false],
  ] as const)(
    'serves the creator their own blocked image through %s: %s',
    async (_, apiKey, served) => {
      const page = await feed({ id: CREATOR }, MATURE, apiKey);
      expect(page[10] ?? []).toEqual(served ? [101] : []);
    }
  );

  it.each([
    ['a session', false],
    ['a full-scope key', 'full'],
  ] as const)("does not hold a moderator to the site's tags through %s", async (_, apiKey) => {
    expect(await feed({ id: 1, isModerator: true }, MATURE, apiKey)).toEqual(ALL_WITH_BLOCKED);
  });

  it("holds a moderator's narrow-scope key to the site's tags and blocked images, as anyone's", async () => {
    expect(await feed({ id: 1, isModerator: true }, MATURE, true)).toEqual({
      1: [11],
      4: [41],
      5: [52],
    });
  });

  it.each([
    ['a session', false],
    ['an API key', true],
  ])(
    'reads an empty level as public for %s: no mature minor image, nothing blocked or unrated',
    async (_, apiKey) => {
      const { getImagesForPosts } = await import('~/server/services/image.service');
      vi.mocked(getImagesForPosts).mockClear();
      // Posts 8 (a mature minor image) and 9 (blocked and unrated images) are not served.
      expect(await feed(VIEWER, 0, apiKey)).toEqual({ 1: [11], 3: [31], 5: [52], 7: [71] });
      expect(vi.mocked(getImagesForPosts).mock.calls[0][0]).toMatchObject({
        browsingLevel: publicBrowsingLevelsFlag,
      });
    }
  );

  it('reads an empty level as public for a signed-out caller too', async () => {
    expect(await feed(undefined, 0)).toEqual({ 1: [11], 3: [31], 4: [41], 5: [52], 7: [71] });
  });

  it("pages by the query's rows: a post that drops is not refilled, and the cursor is the row past the page", async () => {
    h.rows = 3; // limit 2, plus the one past the page
    const result = await page(undefined, NsfwLevel.PG, false, 2);
    // Post 2's only image is excluded: its slot is not refilled by post 3.
    expect(result.items.map((p) => p.id)).toEqual([1]);
    // The cursor is post 3's, as when nothing is excluded and post 2 is the last listed.
    h.addons = [];
    const unfiltered = await page(undefined, NsfwLevel.PG, false, 2);
    expect(unfiltered.items.map((p) => p.id)).toEqual([1, 2]);
    expect(result.nextCursor).toBeDefined();
    expect(result.nextCursor).toEqual(unfiltered.nextCursor);
    h.rows = 2;
    expect((await page(undefined, NsfwLevel.PG, false, 2)).nextCursor).toBeUndefined();
  });

  describe("a moderator's own visibility of posts", () => {
    const pendingFeed = (apiKey: boolean | 'full') =>
      caller({ id: 1, isModerator: true }, apiKey).getInfinite({
        limit: 20,
        sort: PostSort.Newest,
        period: MetricTimeframe.AllTime,
        periodMode: 'published',
        browsingLevel: MATURE,
        pending: true,
      } as never);
    const privateHidden = () => h.sql.includes(`p."availability" != 'Private'`);
    // Others' unrated (unscanned) posts: the moderator's pending clause has no owner condition.
    const othersUnrated = () => /OR p\."nsfwLevel" = 0\)/.test(h.sql);

    it.each([
      ['a session', false],
      ['a full-scope key', 'full'],
    ] as const)('keeps them through %s', async (_, apiKey) => {
      await pendingFeed(apiKey);
      expect(privateHidden()).toBe(false);
      expect(othersUnrated()).toBe(true);
    });

    it('does not reach a narrow-scope key: no private posts, no unscanned post, its own included', async () => {
      await pendingFeed(true);
      expect(privateHidden()).toBe(true);
      expect(othersUnrated()).toBe(false);
      expect(h.sql).not.toContain(`p."nsfwLevel" = 0 AND p."userId" =`);
    });

    const asModerator = async (apiKey: boolean | 'full', extra: Record<string, unknown>) =>
      caller({ id: 1, isModerator: true }, apiKey).getInfinite({
        limit: 20,
        sort: PostSort.Newest,
        period: MetricTimeframe.AllTime,
        periodMode: 'published',
        browsingLevel: MATURE,
        ...extra,
      } as never);
    const THROUGH = [
      ['a session', false, true],
      ['a full-scope key', 'full', true],
      ['a narrow-scope key', true, false],
    ] as const;

    it.each(THROUGH)(
      "on another user's profile, %s sees their drafts: %s",
      async (_, apiKey, yes) => {
        dbMock.dbRead.user.findFirst.mockResolvedValue({ id: CREATOR } as never);
        await asModerator(apiKey, { username: `user${CREATOR}`, draftOnly: true });
        // As a WHERE condition: the cursor's CASE also reads `"publishedAt" IS NULL`.
        expect(/AND\s+p\."publishedAt" IS NULL/.test(h.sql)).toBe(yes);
        expect(h.sql.includes(`p."publishedAt" <= NOW()`)).toBe(!yes);
      }
    );

    it.each(THROUGH)(
      'a post on an unpublished model version, through %s, is listed: %s',
      async (_, apiKey, yes) => {
        h.extraPosts = [{ ...POSTS[0], id: 11, cursorId: 11, modelVersionId: 500 }];
        const { items } = await asModerator(apiKey, {});
        expect(items.some((p) => p.id === 11)).toBe(yes);
      }
    );

    it.each(THROUGH)(
      "a POI model version's posts, through %s, are served: %s",
      async (_, apiKey, yes) => {
        dbMock.dbRead.modelVersion.findUnique.mockResolvedValue({
          model: { poi: true, userId: CREATOR },
        } as never);
        const { items } = await asModerator(apiKey, { modelVersionId: 500 });
        expect(items.length > 0).toBe(yes);
      }
    );

    it.each(THROUGH)('fetches images, through %s, as a moderator: %s', async (_, apiKey, yes) => {
      const { getImagesForPosts } = await import('~/server/services/image.service');
      vi.mocked(getImagesForPosts).mockClear();
      await asModerator(apiKey, {});
      const { user } = vi.mocked(getImagesForPosts).mock.calls[0][0];
      expect(!!user?.isModerator).toBe(yes);
      // A narrow key fetches images signed out: no id, so no owner carve-out either.
      expect(user?.id).toBe(yes ? 1 : undefined);
    });
  });
});
