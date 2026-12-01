import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

const { createMultiAccountBuzzTransaction } = vi.hoisted(() => ({
  createMultiAccountBuzzTransaction: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({ createMultiAccountBuzzTransaction }));

import {
  getPaginatedPurchasableRewards,
  purchasableRewardPurchase,
} from '~/server/services/purchasable-reward.service';

const heldCover = () => ({
  id: 1,
  url: 'cover.png',
  nsfwLevel: 1,
  userId: 999,
  ingestion: 'Scanned',
  needsReview: 'csam',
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

  it('a purchase returns the reward with its held cover reduced', async () => {
    dbMock.dbRead.userPurchasedRewards.findFirst.mockResolvedValue(null as never);
    dbMock.dbWrite.purchasableReward.findUniqueOrThrow.mockResolvedValue({
      id: 5,
      title: 'Reward',
      usage: 'MultiUse',
      unitPrice: 100,
      codes: ['CODE-1'],
      archived: false,
      availableCount: null,
      availableFrom: null,
      availableTo: null,
      _count: { purchases: 0 },
      coverImageId: 1,
      coverImage: heldCover(),
    } as never);
    createMultiAccountBuzzTransaction.mockResolvedValue({ transactionCount: 1 });
    dbMock.dbWrite.userPurchasedRewards.create.mockResolvedValue({
      code: 'CODE-1',
      meta: {},
      purchasableReward: { id: 5, title: 'Reward', coverImage: heldCover() },
    } as never);

    const record = await purchasableRewardPurchase({
      userId: 101,
      purchasableRewardId: 5,
      buzzType: 'yellow',
    } as never);

    expect(record).toMatchObject({ code: 'CODE-1', purchasableReward: { id: 5 } });
    expectHeldOnly(record.purchasableReward?.coverImage);
  });
});
