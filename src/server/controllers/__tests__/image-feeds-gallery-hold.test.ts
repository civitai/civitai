import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';
import type * as PostService from '~/server/services/post.service';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * The post feed's gallery hold. image.getInfinite's cases (its held level, its by-id hold, its
 * credential views) went with its Node implementation: the Go feed service answers it, and its own
 * tests cover them (apps/feed-go: the gallery gates and the `ids` hold, DESIGN.md §14.2).
 */

const { getPostsInfinite, heldLevel } = vi.hoisted(() => ({
  getPostsInfinite: vi.fn(async () => ({ items: [], nextCursor: undefined })),
  heldLevel: vi.fn(),
}));

vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PostService>()),
  getPostsInfinite,
}));
vi.mock('~/server/services/model.service', () => ({
  getHeldGalleryLevel: heldLevel,
  isModelGalleryWithheld: async () => false,
  getGalleryPostIds: async (selector: { postIds?: number[] | null }) => ({
    postIds: selector.postIds,
  }),
}));

const { getPostsInfiniteHandler } = await import('~/server/controllers/post.controller');

const ctx = (imageIndexFeed: boolean, isModerator = false) =>
  ({
    user: { id: 7, isModerator },
    features: { imageIndexFeed, datapacketRead: false },
    req: { headers: {} },
    ip: '127.0.0.1',
  } as unknown as Context);

const fetchedLevel = (fetch: typeof getPostsInfinite) =>
  (fetch.mock.calls[0] as unknown as [{ browsingLevel: number }])[0].browsingLevel;

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps a resolved or rejected value, so one test's would reach the next.
  heldLevel.mockReset();
});

describe("post.getInfinite on a held model's version", () => {
  const run = (browsingLevel: number) =>
    getPostsInfiniteHandler({
      input: { limit: 10, browsingLevel, modelVersionId: 10 } as never,
      ctx: ctx(true),
    });

  it('holds a moderator who comes through an app they authorised', async () => {
    heldLevel.mockResolvedValue(NsfwLevel.PG);

    await getPostsInfiniteHandler({
      input: { limit: 10, browsingLevel: allBrowsingLevelsFlag, modelVersionId: 10 } as never,
      ctx: { ...ctx(true, true), subject: { type: 'oauth', id: 'app' } } as unknown as Context,
    });

    expect(fetchedLevel(getPostsInfinite)).toBe(NsfwLevel.PG);
  });

  it('holds a page of posts named by id', async () => {
    heldLevel.mockResolvedValue(NsfwLevel.PG);

    await getPostsInfiniteHandler({
      input: { limit: 10, browsingLevel: allBrowsingLevelsFlag, ids: [100] } as never,
      ctx: ctx(true),
    });

    expect(heldLevel).toHaveBeenCalledWith(expect.objectContaining({ postIds: [100] }));
    expect(fetchedLevel(getPostsInfinite)).toBe(NsfwLevel.PG);
  });

  it('serves the posts only at the held level', async () => {
    heldLevel.mockResolvedValue(NsfwLevel.PG);

    await run(allBrowsingLevelsFlag);

    expect(heldLevel).toHaveBeenCalledWith(expect.objectContaining({ modelVersionId: 10 }));
    expect(fetchedLevel(getPostsInfinite)).toBe(NsfwLevel.PG);
  });

  it('returns an empty page, fetching nothing, when no asked level is held', async () => {
    heldLevel.mockResolvedValue(NsfwLevel.PG);

    const result = await run(nsfwBrowsingLevelsFlag);

    expect(result.items).toEqual([]);
    expect(getPostsInfinite).not.toHaveBeenCalled();
  });

  it('serves a moderator the level asked for, where a non-moderator is held', async () => {
    heldLevel.mockResolvedValue(NsfwLevel.PG);
    const input = { limit: 10, browsingLevel: allBrowsingLevelsFlag, modelVersionId: 10 } as never;

    await getPostsInfiniteHandler({ input, ctx: ctx(true, true) });
    await getPostsInfiniteHandler({ input, ctx: ctx(true) });

    const levels = getPostsInfinite.mock.calls.map(
      (call) => (call as unknown as [{ browsingLevel: number }])[0].browsingLevel
    );
    expect(levels).toEqual([allBrowsingLevelsFlag, NsfwLevel.PG]);
  });

  it('leaves an unheld version at the level asked for', async () => {
    heldLevel.mockResolvedValue(undefined);

    await run(allBrowsingLevelsFlag);

    expect(fetchedLevel(getPostsInfinite)).toBe(allBrowsingLevelsFlag);
  });
});

describe('a narrow-scope key reads the post feed as a plain signed-in viewer', () => {
  const credential = (tokenScope: bigint) => ({
    apiKeyId: 1,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 1 },
    tokenScope,
  });
  it.each([
    ['a scoped key', credential(TokenScope.ModelsRead), false],
    ['a full-access key (control)', credential(TokenScope.Full), true],
  ])('%s: owner and moderator views %s', async (_, key, elevated) => {
    const viewer = { ...ctx(false, true), ...key } as unknown as Context;
    await getPostsInfiniteHandler({ input: { username: 'someone' } as never, ctx: viewer });

    const view = { asModerator: elevated, asOwner: elevated };
    expect(getPostsInfinite).toHaveBeenCalledWith(expect.objectContaining(view));
  });
});
