import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getUserPurchasedRewards } from '~/server/services/user.service';

const cover = (needsReview: string) => ({
  id: 1,
  url: 'cover.png',
  nsfwLevel: 1,
  userId: 999,
  modelRestricted: false,
  ingestion: 'Scanned',
  needsReview,
  blockedFor: 'csam',
  meta: null,
  metadata: { width: 1, ruleId: 'rule-csam-1', ruleReason: 'csam hold', blockPublishedAppId: 7 },
});
const heldCover = cover('tag');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getUserPurchasedRewards', () => {
  it('serves a held reward cover with only that it is held', async () => {
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      {
        code: 'CODE-1',
        meta: {},
        purchasableReward: { id: 5, title: 'Reward', coverImage: heldCover },
      },
    ] as never);

    const [purchase] = await getUserPurchasedRewards({ userId: 101 });

    expect(purchase).toMatchObject({
      code: 'CODE-1',
      purchasableReward: { id: 5, title: 'Reward' },
    });
    expect(purchase.purchasableReward?.coverImage).toMatchObject({
      needsReview: 'review',
      blockedFor: null,
      metadata: { width: 1 },
    });
    expect(JSON.stringify(purchase.purchasableReward)).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  it('withholds a reward cover held for csam', async () => {
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      {
        code: 'CODE-1',
        meta: {},
        purchasableReward: { id: 5, title: 'Reward', coverImage: cover('csam') },
      },
    ] as never);

    const [purchase] = await getUserPurchasedRewards({ userId: 101 });

    expect(purchase.purchasableReward).toMatchObject({ id: 5, coverImage: null });
    expect(JSON.stringify(purchase.purchasableReward)).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  it('keeps a purchase whose reward or cover is gone', async () => {
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      { code: 'A', meta: {}, purchasableReward: null },
      { code: 'B', meta: {}, purchasableReward: { id: 6, title: 'No cover', coverImage: null } },
    ] as never);

    await expect(getUserPurchasedRewards({ userId: 101 })).resolves.toEqual([
      { code: 'A', meta: {}, purchasableReward: null },
      { code: 'B', meta: {}, purchasableReward: { id: 6, title: 'No cover', coverImage: null } },
    ]);
  });
});
