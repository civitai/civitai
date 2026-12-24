import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';
import type * as ImageService from '~/server/services/image.service';

/**
 * Which backend served the page is decided in this handler, so this is where the
 * routing guard lives. Both branches must name themselves in `source`: an unnamed
 * DB page is indistinguishable on the wire from an index page that returned nothing.
 * No client consumes `source` today — these tests are what keep the two branches
 * distinguishable.
 */

const { getAllImagesMock, getAllImagesIndexMock } = vi.hoisted(() => ({
  getAllImagesMock: vi.fn(),
  getAllImagesIndexMock: vi.fn(),
}));

// Not a held-gallery test: no model is held.
vi.mock('~/server/services/model.service', () => ({
  getHeldGalleryLevel: async () => undefined,
  isModelGalleryWithheld: async () => false,
  getGalleryPostIds: async (selector: { postIds?: number[] | null }) => ({
    postIds: selector.postIds,
  }),
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getAllImages: getAllImagesMock,
  getAllImagesIndex: getAllImagesIndexMock,
}));

import { getInfiniteImagesHandler } from '../image.controller';
import {
  getInfiniteImagesSchema,
  isOwnMediaTabRead,
  ownMediaTabNarrowed,
} from '~/server/schema/image.schema';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';

const ctx = {
  user: { id: 7, isModerator: false },
  features: { imageIndexFeed: true, canViewNsfw: true, datapacketRead: false },
  req: { headers: {} },
  ip: '127.0.0.1',
} as unknown as Context;

// `postId` forces requiresDbPath, which is how a query reaches getAllImages
// regardless of the flag.
const dbBoundInput = { limit: 10, browsingLevel: 1, include: [], postId: 5 } as never;
const indexBoundInput = { limit: 10, browsingLevel: 1, include: [] } as never;
// What the remix / challenge / add-to-collection submit pickers send: "show me
// something of mine to submit". The index can serve this shape, which is why it
// used to — and why a freshly published image was missing from the picker for
// as long as the index took to catch up (measured on prod 2026-08-27: 26 of a
// 40-image cohort were still unindexed 13 minutes after publish).
const pickerInput = {
  limit: 50,
  browsingLevel: 1,
  include: [],
  userId: 7,
  publishedOnly: true,
} as never;

describe('getInfiniteImagesHandler and the Hot sort', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAllImagesIndexMock.mockResolvedValue({ nextCursor: '10', items: [], source: 'feed' });
  });
  const hotInput = { ...(indexBoundInput as object), sort: 'Hot' } as never;
  const sentSort = () => getAllImagesIndexMock.mock.calls[0][0].sort;

  // `sort` is a plain input: an open tab or a shared link sends Hot whatever the menu offers.
  it('asks for Most Reactions while imageHotSort is off', async () => {
    await getInfiniteImagesHandler({ input: hotInput, ctx });
    expect(sentSort()).toBe('Most Reactions');
  });

  it('asks for Hot with imageHotSort on, and passes on the sort a refusal was served in', async () => {
    const hotCtx = {
      ...ctx,
      features: { ...(ctx as unknown as { features: object }).features, imageHotSort: true },
    } as typeof ctx;
    getAllImagesIndexMock.mockResolvedValue({
      items: [],
      source: 'feed',
      servedSort: 'Most Reactions',
    });
    const result = await getInfiniteImagesHandler({ input: hotInput, ctx: hotCtx });
    expect(sentSort()).toBe('Hot');
    expect(result).toMatchObject({ servedSort: 'Most Reactions' });
  });

  // getAllImages has no Hot order: left as Hot, the page would come back newest-first under a Hot menu.
  it('serves a DB-path Hot request as Most Reactions and says so', async () => {
    const hotCtx = {
      ...ctx,
      features: { ...(ctx as unknown as { features: object }).features, imageHotSort: true },
    } as typeof ctx;
    getAllImagesMock.mockResolvedValue({ nextCursor: undefined, items: [] });
    const input = { ...(dbBoundInput as object), sort: 'Hot' } as never;
    const result = await getInfiniteImagesHandler({ input, ctx: hotCtx });
    expect(getAllImagesMock.mock.calls[0][0].sort).toBe('Most Reactions');
    expect(result).toMatchObject({ source: 'db', servedSort: 'Most Reactions' });
  });
});

describe('getInfiniteImagesHandler and a sort the feed menu withholds', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAllImagesIndexMock.mockResolvedValue({ nextCursor: '10', items: [], source: 'feed' });
  });
  const sentSort = () => getAllImagesIndexMock.mock.calls[0][0].sort;
  const withViewer = (user: object | undefined, canViewNsfw: boolean) =>
    ({
      ...ctx,
      user,
      features: { ...(ctx as unknown as { features: object }).features, canViewNsfw },
    } as typeof ctx);
  // Every mature level asked for, and a showNsfw the input schema has no field for: neither is
  // the viewer's setting.
  const asking = (sort: string, extra: object = {}) =>
    ({
      ...(indexBoundInput as object),
      browsingLevel: 31,
      showNsfw: true,
      sort,
      ...extra,
    } as never);

  it('serves a signed-out Newest request as Most Reactions whatever the input says', async () => {
    await getInfiniteImagesHandler({ input: asking('Newest'), ctx: withViewer(undefined, true) });
    expect(sentSort()).toBe('Most Reactions');
  });

  it('serves Oldest as Most Reactions where mature content is not viewable', async () => {
    const user = { id: 7, isModerator: false, showNsfw: true };
    await getInfiniteImagesHandler({ input: asking('Oldest'), ctx: withViewer(user, false) });
    expect(sentSort()).toBe('Most Reactions');
  });

  it('keeps Newest for a viewer with mature content on, and for a moderator anywhere', async () => {
    const user = { id: 7, isModerator: false, showNsfw: true };
    await getInfiniteImagesHandler({ input: asking('Newest'), ctx: withViewer(user, true) });
    const moderator = { id: 8, isModerator: true, showNsfw: false };
    await getInfiniteImagesHandler({ input: asking('Newest'), ctx: withViewer(moderator, false) });
    expect(getAllImagesIndexMock.mock.calls.map(([input]) => input.sort)).toEqual([
      'Newest',
      'Newest',
    ]);
  });

  // The edge cache keys on the URL, not the region: an answer the region alone decides is not cached.
  it('turns the edge cache off when the region alone decides the sort', async () => {
    const guestOn = (canViewNsfw: boolean) =>
      ({
        ...withViewer(undefined, canViewNsfw),
        domain: 'blue',
        cache: { edgeTTL: 60, browserTTL: 60 },
      } as unknown as typeof ctx & { cache: { edgeTTL: number; browserTTL: number } });
    const restricted = guestOn(false);
    await getInfiniteImagesHandler({ input: asking('Oldest'), ctx: restricted });
    expect(restricted.cache).toEqual({ edgeTTL: 0, browserTTL: 0 });
    // A signed-out Newest is Most Reactions in every region: still cacheable.
    const open = guestOn(true);
    await getInfiniteImagesHandler({ input: asking('Newest'), ctx: open });
    expect(open.cache).toEqual({ edgeTTL: 60, browserTTL: 60 });
  });

  it("keeps Newest on the session user's own media, not on another user's", async () => {
    getAllImagesMock.mockResolvedValue({ nextCursor: undefined, items: [] });
    const user = { id: 7, isModerator: false, showNsfw: false };
    await getInfiniteImagesHandler({
      input: asking('Newest', { userId: 7 }),
      ctx: withViewer(user, false),
    });
    // The owner exemption is the session's id: a guest or another user naming userId 7 gets none.
    await getInfiniteImagesHandler({
      input: asking('Newest', { userId: 7 }),
      ctx: withViewer(undefined, true),
    });
    const other = { id: 8, isModerator: false, showNsfw: false };
    await getInfiniteImagesHandler({
      input: asking('Newest', { userId: 7 }),
      ctx: withViewer(other, true),
    });
    // The owner's own tab in Newest order is read from Postgres ("the owner's own media tab", below).
    expect(getAllImagesMock.mock.calls.map(([input]) => input.sort)).toEqual(['Newest']);
    expect(getAllImagesIndexMock.mock.calls.map(([input]) => input.sort)).toEqual([
      'Most Reactions',
      'Most Reactions',
    ]);
  });

  it('keeps Newest on the music feed for a signed-out viewer where mature content is viewable', async () => {
    const input = asking('Newest', { types: ['audio'] });
    await getInfiniteImagesHandler({ input, ctx: withViewer(undefined, true) });
    expect(sentSort()).toBe('Newest');
  });
});

describe('getInfiniteImagesHandler names the backend that served the page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getAllImagesMock.mockResolvedValue({ nextCursor: '10', items: [] });
    getAllImagesIndexMock.mockResolvedValue({ nextCursor: '10', items: [], source: 'meili' });
  });

  it('reports db when the query can only be served by the database', async () => {
    const result = await getInfiniteImagesHandler({ input: dbBoundInput, ctx });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(result.source).toBe('db');
  });

  it("serves the viewer's hidden images from the database", async () => {
    const input = { limit: 10, browsingLevel: 1, include: [], hidden: true } as never;
    const result = await getInfiniteImagesHandler({ input, ctx });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(result.source).toBe('db');
  });

  // 🔴 The ONLY test that varies `features.imageIndexFeed`. Every other test in this
  // file shares one ctx with it hardcoded true, so without this the flag conjunct in
  // `useIndex` can be deleted outright and nothing in the suite goes red. It replaces
  // the flag-off test that died with the BitDex routing it was written against.
  it('reports db when the index feed flag is off and the database serves a broad query', async () => {
    const flagOffCtx = {
      ...ctx,
      features: { ...(ctx as unknown as { features: object }).features, imageIndexFeed: false },
    } as typeof ctx;

    const result = await getInfiniteImagesHandler({ input: indexBoundInput, ctx: flagOffCtx });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(result.source).toBe('db');
  });

  // 🔴 The `!!input.hubId ||` arm of `useIndex`. Without this, deleting that arm
  // passes every test in the repo — measured: 247 passed. A hub would then route to
  // getAllImages with the index flag off, which throws rather than leaking, but the
  // routing decision itself would be unpinned. `userHubs` is needed or the handler's
  // own hub guard refuses before routing.
  it('pins a hub to the index even with the index feed flag off', async () => {
    const flagOffCtx = {
      ...ctx,
      features: {
        ...(ctx as unknown as { features: object }).features,
        imageIndexFeed: false,
        userHubs: true,
      },
    } as typeof ctx;

    const result = await getInfiniteImagesHandler({
      input: { ...(indexBoundInput as object), hubId: 3 } as never,
      ctx: flagOffCtx,
    });

    expect(getAllImagesIndexMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesMock).not.toHaveBeenCalled();
    expect(result.source).toBe('meili');
  });

  // 🔴 The `userHubs` refusal at image.controller.ts:283-284, which nothing else
  // witnesses: deleting BOTH those lines leaves 115 tests green across all six
  // hub-adjacent suites. `hubId` is a plain URL param, so without the refusal
  // `/images?hubId=N` keeps serving a hub after the flag is turned back off.
  // The neither-mock assertion is load-bearing: a change that refused AFTER
  // dispatching would satisfy a throw-only assertion.
  it('refuses a hub outright when userHubs is off, without dispatching', async () => {
    const hubsOffCtx = {
      ...ctx,
      features: {
        ...(ctx as unknown as { features: object }).features,
        userHubs: false,
      },
    } as typeof ctx;

    await expect(
      getInfiniteImagesHandler({
        input: { ...(indexBoundInput as object), hubId: 3 } as never,
        ctx: hubsOffCtx,
      })
    ).rejects.toThrow();

    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(getAllImagesMock).not.toHaveBeenCalled();
  });

  it('passes the index path’s own source through untouched', async () => {
    const result = await getInfiniteImagesHandler({ input: indexBoundInput, ctx });

    expect(getAllImagesIndexMock).toHaveBeenCalledTimes(1);
    expect(result.source).toBe('meili');
  });

  // 🔴 The picker beats the index feature flag on purpose, and that is the point
  // of the test. `requiresImageDbPath` is evaluated first, so a DB-bound query
  // stays on the database however `imageIndexFeed` is set. Reorder the `useIndex`
  // expression so the flag wins and this goes red — nothing else in the suite would.
  it('serves the own-content submit picker from the database even with the index feed on', async () => {
    const result = await getInfiniteImagesHandler({ input: pickerInput, ctx });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(result.source).toBe('db');
  });

  // 🔴 Both halves of the routing pair are plain URL params, so without the
  // caller check in the handler this is `/images?userId=<anyone>&publishedOnly=true`
  // pinning an arbitrary creator's feed to raw SQL for any visitor. The pickers
  // only ever send the signed-in user's own id, so scoping costs the fix nothing.
  it('leaves another creator on the index even with publishedOnly set', async () => {
    const result = await getInfiniteImagesHandler({
      input: { ...(pickerInput as object), userId: 999 } as never,
      ctx,
    });

    expect(getAllImagesIndexMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesMock).not.toHaveBeenCalled();
    // Withdrawn, not forwarded — the flag only suppresses the caller's own
    // unpublished carve-out, which cannot match rows scoped to someone else.
    expect(getAllImagesIndexMock.mock.calls[0][0].publishedOnly).toBeUndefined();
    expect(result.source).toBe('meili');
  });

  // ids alone must reach the DB for a non-owner; the index feed ignores ids and returns the creator's newest.
  it('serves an ids query from the database for a viewer who is not the owner', async () => {
    const result = await getInfiniteImagesHandler({
      input: { ...(pickerInput as object), userId: 999, ids: [1, 2] } as never,
      ctx,
    });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(getAllImagesMock.mock.calls[0][0].ids).toEqual([1, 2]);
    expect(result.source).toBe('db');
  });

  it('leaves a broad feed on the index when only publishedOnly is set', async () => {
    // The control for the case above: it is the PAIR that routes. Without a
    // userId this is a site-wide feed, and routing it to the DB would be a
    // broad-feed escape hatch anyone could type into a URL.
    const result = await getInfiniteImagesHandler({
      input: { limit: 10, browsingLevel: 1, include: [], publishedOnly: true } as never,
      ctx,
    });

    expect(getAllImagesIndexMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesMock).not.toHaveBeenCalled();
  });

  it("serves a creator's Requiring Metadata filter from the database", async () => {
    const input = { limit: 10, browsingLevel: 1, include: [], userId: 7, requiringMeta: true };
    const result = await getInfiniteImagesHandler({ input: input as never, ctx });

    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesIndexMock).not.toHaveBeenCalled();
    expect(result.source).toBe('db');
  });

  it('leaves a broad feed on the index when only requiringMeta is set', async () => {
    const input = { limit: 10, browsingLevel: 1, include: [], requiringMeta: true };
    await getInfiniteImagesHandler({ input: input as never, ctx });

    expect(getAllImagesIndexMock).toHaveBeenCalledTimes(1);
    expect(getAllImagesMock).not.toHaveBeenCalled();
  });

  it('reports db when the index path fell back and said so', async () => {
    getAllImagesIndexMock.mockResolvedValue({ nextCursor: '10', items: [], source: 'db' });

    const result = await getInfiniteImagesHandler({ input: indexBoundInput, ctx });

    expect(result.source).toBe('db');
  });
});

/**
 * The owner's own media tab in Newest or Oldest order is read from Postgres with `ownerSeesHeld`, so
 * their held and still-scanning images show; the feed has neither. The owner is the session user,
 * never the `userId` in the input, and every other viewer and shape keeps the path it had.
 */
describe("the owner's own media tab", () => {
  beforeEach(() => vi.clearAllMocks());
  const OWNER = 7;
  const ctxFor = (user: object | undefined, extra: object = {}) =>
    ({
      user,
      features: { imageIndexFeed: true, canViewNsfw: true, datapacketRead: false },
      req: { headers: {} },
      ip: '127.0.0.1',
      ...extra,
    } as unknown as Context);
  const owner = { id: OWNER, isModerator: false, showNsfw: true };
  const tab = (extra: object = {}) =>
    ({
      limit: 50,
      browsingLevel: 1,
      include: [],
      userId: OWNER,
      username: 'owner',
      sort: 'Newest',
      ...extra,
    } as never);

  /** Which read served the request, and the `ownerSeesHeld` a Postgres read was given. */
  async function served(input: never, ctx: Context) {
    vi.clearAllMocks();
    getAllImagesMock.mockResolvedValue({ nextCursor: undefined, items: [] });
    getAllImagesIndexMock.mockResolvedValue({ nextCursor: undefined, items: [], source: 'feed' });
    await getInfiniteImagesHandler({ input, ctx });
    if (getAllImagesIndexMock.mock.calls.length) {
      expect(getAllImagesMock).not.toHaveBeenCalled();
      return 'index';
    }
    expect(getAllImagesMock).toHaveBeenCalledTimes(1);
    return getAllImagesMock.mock.calls[0][0].ownerSeesHeld ? 'db, owner' : 'db';
  }

  it.each(['Newest', 'Oldest'])(
    'is read from Postgres with ownerSeesHeld in %s order',
    async (sort) => {
      expect(await served(tab({ sort }), ctxFor(owner))).toBe('db, owner');
    }
  );

  it('stays on the feed under a reaction sort (a known limit: held images do not show there)', async () => {
    expect(await served(tab({ sort: 'Most Reactions' }), ctxFor(owner))).toBe('index');
  });

  it('is decided by the session user: another viewer naming the owner in userId gets the feed', async () => {
    const stranger = { id: 8, isModerator: false, showNsfw: true };
    expect(await served(tab(), ctxFor(stranger))).toBe('index');
    expect(await served(tab(), ctxFor(undefined))).toBe('index');
  });

  it("gives a moderator on someone else's profile the feed, as before", async () => {
    const moderator = { id: 9, isModerator: true, showNsfw: true };
    expect(await served(tab(), ctxFor(moderator))).toBe('index');
  });

  it('treats a moderator on their own profile as its owner', async () => {
    const moderator = { id: OWNER, isModerator: true, showNsfw: true };
    expect(await served(tab(), ctxFor(moderator))).toBe('db, owner');
  });

  it("does not lift holds for the owner's scoped API key, which has no owner view", async () => {
    const key = {
      apiKeyId: 1,
      apiKeyType: 'User',
      subject: { type: 'apiKey', id: 1 },
      tokenScope: 1n,
    };
    expect(await served(tab(), ctxFor(owner, key))).toBe('index');
  });

  it('sends a filtered owner read to the feed, where Postgres would walk the whole gallery', async () => {
    expect(await served(tab({ baseModels: ['SDXL 1.0'] }), ctxFor(owner))).toBe('index');
    expect(await served(tab({ withMeta: true, include: ['meta'] }), ctxFor(owner))).toBe('index');
  });

  it("leaves the owner's drafts and submit pickers on the reads they had", async () => {
    expect(await served(tab({ notPublished: true }), ctxFor(owner))).toBe('index');
    // The picker is a Postgres read already; it must not start listing held images.
    expect(await served(tab({ publishedOnly: true }), ctxFor(owner))).toBe('db');
  });

  it('passes ownerSeesHeld only for the owner when the feed is off', async () => {
    const off = { imageIndexFeed: false, canViewNsfw: true, datapacketRead: false };
    expect(await served(tab(), { ...ctxFor(owner), features: off } as Context)).toBe('db, owner');
    const stranger = { id: 8, isModerator: false, showNsfw: true };
    expect(await served(tab(), { ...ctxFor(stranger), features: off } as Context)).toBe('db');
  });
});

describe("a narrowing filter on the owner's own media tab", () => {
  // Postgres walks the owner's whole gallery by id for one of these, so it goes to the feed.
  const NARROWING: Record<string, unknown> = {
    baseModels: ['SDXL 1.0'],
    tools: [1],
    techniques: [1],
    tags: [1],
    fromPlatform: true,
    withMeta: true,
    include: ['meta'],
    period: MetricTimeframe.Week,
    modelVersionId: 1,
    model3dId: 1,
  };
  // Narrowing, but the feed mapper refuses them beside a userId (an empty page), so they stay on Postgres.
  const FEED_REFUSED: Record<string, unknown> = {
    generation: ['txt2img'],
    followed: true,
    reviewId: 1,
    newCreators: true,
  };
  // Bounded on the owner read, never reaching its SQL, or already routed by requiresImageDbPath,
  // the hub check or isOwnMediaTabRead itself.
  const TAB_SHAPE = [
    ...['sort', 'types', 'browsingLevel', 'preCapBrowsingLevel', 'cursor', 'limit', 'skip'],
    ...[
      'userId',
      'username',
      'periodMode',
      'jumpTo',
      'withTags',
      'includeBaseModel',
      'includePG13',
    ],
    // Owner carve-out (`OR i."userId" = owner`) or a per-row exclusion that rarely rejects.
    ...['excludedTagIds', 'hideChallenges', 'excludedUserIds', 'disablePoi', 'disableMinor'],
    // No filter in getAllImages' SQL (on the feed, withoutUnservedFilters drops the last four and the
    // mapper refuses remixOfId).
    ...['remixOfId', 'remixesOnly', 'nonRemixesOnly', 'hideAutoResources', 'hideManualResources'],
    // Stripped by the handler before routing.
    ...['hatSort', 'hatTeams', 'hatTurfMine', 'hatTurfExpired', 'hideTurfHats', 'hideWornHats'],
    // Visibility flags for the owner or a moderator, not narrowing filters on the tab.
    ...['pending', 'scheduled', 'notPublished', 'poiOnly', 'minorOnly', 'pendingReviewOnly'],
    // requiresImageDbPath, the hub refusal, or a collection-only key.
    ...['hidden', 'reactions', 'requiringMeta', 'postId', 'postIds', 'collectionId', 'imageId'],
    ...['ids', 'modelId', 'prioritizedUserIds', 'publishedOnly', 'collectionTagId', 'hubId'],
    'hubExcludedSources',
  ];
  const NARROWING_INCLUDES = ['meta'];

  const unwrap = (schema: any): any => {
    if (schema?.shape) return schema;
    if (schema?.in) return unwrap(schema.in);
    if (schema?.element) return unwrap(schema.element);
    if (typeof schema?.unwrap === 'function') return unwrap(schema.unwrap());
    if (schema?.def?.innerType) return unwrap(schema.def.innerType);
    return schema;
  };
  const shape = unwrap(getInfiniteImagesSchema).shape as Record<string, unknown>;
  const enumValues = (key: string) => (unwrap(shape[key]) as { options: string[] }).options;

  // What UserMediaInfinite sends with no filter chosen.
  const bareTab = (type: MediaType) => ({
    sort: 'Newest',
    period: MetricTimeframe.AllTime,
    userId: 7,
    username: 'owner',
    types: [type],
    withMeta: false,
    fromPlatform: false,
    tools: [],
    techniques: [],
    requiringMeta: false,
    include: ['cosmetics'],
  });

  it('classifies every input key exactly once', () => {
    const keys = Object.keys(shape);
    expect(keys.length).toBeGreaterThan(40);
    const unclassified = keys.filter(
      (k) => !(k in NARROWING) && !(k in FEED_REFUSED) && !TAB_SHAPE.includes(k)
    );
    const both = [...TAB_SHAPE, ...Object.keys(FEED_REFUSED)].filter(
      (k, i, all) => k in NARROWING || all.indexOf(k) !== i
    );
    const stale = [...Object.keys(NARROWING), ...Object.keys(FEED_REFUSED), ...TAB_SHAPE].filter(
      (k) => !keys.includes(k)
    );
    expect({ unclassified, both, stale }).toEqual({ unclassified: [], both: [], stale: [] });
  });

  it('classifies every include and media type value', () => {
    const includes = enumValues('include');
    expect(includes).toContain('cosmetics');
    for (const value of includes)
      expect(ownMediaTabNarrowed({ include: [value] }), value).toBe(
        NARROWING_INCLUDES.includes(value)
      );
    const types = enumValues('types');
    expect(types).toEqual(expect.arrayContaining(Object.values(MediaType)));
    for (const value of types)
      expect(ownMediaTabNarrowed({ ...bareTab(MediaType.image), types: [value] } as never)).toBe(
        false
      );
  });

  it.each([MediaType.image, MediaType.video])('leaves the bare %s tab on Postgres', (type) => {
    expect(ownMediaTabNarrowed(bareTab(type) as never)).toBe(false);
    expect(isOwnMediaTabRead(bareTab(type) as never, 7)).toBe(true);
  });

  it.each(Object.entries(NARROWING))('sends the owner read with %s to the feed', (key, value) => {
    const input = { ...bareTab(MediaType.image), [key]: value } as never;
    expect(ownMediaTabNarrowed(input)).toBe(true);
    expect(isOwnMediaTabRead(input, 7)).toBe(false);
  });

  it.each(Object.entries(FEED_REFUSED))(
    'keeps the owner read with %s on Postgres',
    (key, value) => {
      const input = { ...bareTab(MediaType.image), [key]: value } as never;
      expect(ownMediaTabNarrowed(input)).toBe(false);
      expect(isOwnMediaTabRead(input, 7)).toBe(true);
    }
  );
});
