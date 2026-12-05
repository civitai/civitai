import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { getUserPurchasedRewards } from '~/server/services/user.service';

const cover = {
  id: 1,
  url: 'cover.png',
  nsfwLevel: 1,
  userId: 999,
  modelRestricted: false,
  ingestion: 'Scanned',
  needsReview: null,
  blockedFor: null,
  meta: null,
  metadata: { width: 1, ruleId: 'rule-1', ruleReason: 'reason', blockPublishedAppId: 7 },
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getUserPurchasedRewards', () => {
  // Which covers pass is the database's answer (stranger-cover-picker.pglite.test.ts).
  it('sends a servable reward cover without its block provenance', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 1 }]);
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      {
        code: 'CODE-1',
        meta: {},
        purchasableReward: { id: 5, title: 'Reward', coverImage: cover },
      },
    ] as never);

    const [purchase] = await getUserPurchasedRewards({ userId: 101 });

    expect(purchase).toMatchObject({
      code: 'CODE-1',
      purchasableReward: { id: 5, title: 'Reward', coverImage: { id: 1, metadata: { width: 1 } } },
    });
    expect(JSON.stringify(purchase.purchasableReward)).not.toMatch(
      /ruleId|ruleReason|blockPublishedAppId/i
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
