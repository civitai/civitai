import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

import { getPaginatedPurchasableRewards } from '~/server/services/purchasable-reward.service';

const heldCover = (needsReview = 'tag') => ({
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

const expectHeldOnly = (cover: unknown) => {
  expect(cover).toMatchObject({ needsReview: 'review', blockedFor: null, metadata: { width: 1 } });
  expect(JSON.stringify(cover)).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('purchasable reward covers', () => {
  it('the reward list serves a held cover with only that it is held', async () => {
    dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([
      { id: 5, title: 'Reward', coverImage: heldCover() },
    ] as never);
    dbMock.dbRead.purchasableReward.count.mockResolvedValue(1 as never);

    const { items } = await getPaginatedPurchasableRewards({ page: 1, limit: 10 } as never);

    expect(items[0]).toMatchObject({ id: 5 });
    expectHeldOnly(items[0].coverImage);
  });

  it('the reward list withholds a cover held for csam', async () => {
    dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([
      { id: 5, title: 'Reward', coverImage: heldCover('csam') },
    ] as never);
    dbMock.dbRead.purchasableReward.count.mockResolvedValue(1 as never);

    const { items } = await getPaginatedPurchasableRewards({ page: 1, limit: 10 } as never);

    expect(items[0]).toMatchObject({ id: 5, coverImage: null });
    expect(JSON.stringify(items[0])).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
  });
});
