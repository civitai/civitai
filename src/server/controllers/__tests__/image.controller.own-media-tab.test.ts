import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';
import type * as ImageService from '~/server/services/image.service';

/**
 * The owner's own media tab in Newest or Oldest order is read from Postgres with `ownerSeesHeld`, so
 * their held and still-scanning images show; the feed has neither. The owner is the session user,
 * never the `userId` in the input, and every other viewer and shape keeps the path it had.
 */

const { getAllImagesMock, getAllImagesIndexMock } = vi.hoisted(() => ({
  getAllImagesMock: vi.fn(),
  getAllImagesIndexMock: vi.fn(),
}));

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

describe("the owner's own media tab", () => {
  beforeEach(() => vi.clearAllMocks());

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
