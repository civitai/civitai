import { beforeEach, describe, expect, it, vi } from 'vitest';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as Caches from '~/server/redis/caches';
import type * as TagService from '~/server/services/tag.service';
import type { SessionUser } from '~/types/session';

vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  getDbWithoutLag: vi.fn(async () => dbMock.dbRead),
}));
vi.mock('~/server/services/tag.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TagService>()),
  getVotableImageTags: vi.fn(async () => []),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    thumbnailCache: { ...actual.thumbnailCache, fetch: vi.fn(async () => ({})) },
  };
});

import { getPostEditImages } from '~/server/services/post.service';
import { thumbnailCache } from '~/server/redis/caches';

const row = (id: number, index: number | null) => ({ id, index, tools: [], techniques: [] });

/**
 * Uploads made while an earlier one was still in flight could share an index. The editor shows
 * the post in the order this returns, so a tie must fall back to upload order (id) instead of
 * whatever order the rows came back in.
 */
describe('getPostEditImages order', () => {
  beforeEach(() => vi.clearAllMocks());

  it('orders images that share an index by id', async () => {
    vi.mocked(dbMock.dbRead.image.findMany).mockResolvedValue([
      row(30, 3),
      row(11, 1),
      row(10, 1),
      row(21, 3),
      row(5, 2),
    ] as never);

    const images = await getPostEditImages({
      id: 1,
      user: { id: 1 } as SessionUser,
      servableLevels: allBrowsingLevelsFlag,
    });

    expect(images.map((x) => x.id)).toEqual([10, 11, 5, 21, 30]);
  });
});

describe('getPostEditImages thumbnails', () => {
  beforeEach(() => vi.clearAllMocks());

  // A block-marked thumbnail follows the feed's rule: the owner gets it only where the block
  // leaves them the media; a moderator on a session or a full-access key always does.
  it.each([
    ['the owner, an exempt block', { id: 1 }, false, true, 'thumb-7'],
    ['the owner, a block that refuses them', { id: 1 }, false, false, null],
    ['a moderator', { id: 2, isModerator: true }, true, false, 'thumb-7'],
    ['a moderator on a scoped key', { id: 2, isModerator: true }, false, false, null],
  ])('%s', async (_label, user, asModerator, ownerMediaAllowed, expected) => {
    vi.mocked(dbMock.dbRead.image.findMany).mockResolvedValue([row(7, 0)] as never);
    vi.mocked(thumbnailCache.fetch).mockResolvedValue({
      7: {
        id: 70,
        url: 'thumb-7',
        width: 1,
        height: 1,
        nsfwLevel: 1,
        blockMarked: true,
        ownerMediaAllowed,
      },
    } as never);

    const images = await getPostEditImages({
      id: 1,
      user: user as SessionUser,
      servableLevels: allBrowsingLevelsFlag,
      asModerator,
    });

    expect(images.map((x) => x.thumbnailUrl)).toEqual([expected]);
  });
});

// Per moderation ruling: the owner learns only that an image is held, or that their appeal is.
describe('getPostEditImages review holds', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['the owner, a csam hold', false, 'csam', 'review'],
    ['the owner, a poi hold', false, 'poi', 'review'],
    ['the owner, their appeal', false, 'appeal', 'appeal'],
    ['the owner, no hold', false, null, null],
    ['a moderator', true, 'csam', 'csam'],
  ])('%s', async (_label, asModerator, needsReview, expected) => {
    vi.mocked(dbMock.dbRead.image.findMany).mockResolvedValue([
      { ...row(7, 0), needsReview },
    ] as never);

    const images = await getPostEditImages({
      id: 1,
      user: { id: 1, isModerator: asModerator } as SessionUser,
      servableLevels: allBrowsingLevelsFlag,
      asModerator,
    });

    expect(images.map((x) => x.needsReview)).toEqual([expected]);
  });
});
