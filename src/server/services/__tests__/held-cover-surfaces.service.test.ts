import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as BuzzClient from '@civitai/buzz';

const { createMultiTransaction } = vi.hoisted(() => ({ createMultiTransaction: vi.fn() }));

// The buzz service is the process boundary: only its client factory is faked.
vi.mock('@civitai/buzz', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzClient>()),
  createBuzzClient: () => ({ createMultiTransaction }),
}));

const paid = () =>
  createMultiTransaction.mockResolvedValue({
    transactionIds: [{ transactionId: 'tx-1', accountType: 'yellow', amount: 100 }],
    totalAmount: 100,
    transactionCount: 1,
  });

import { dbMock } from '~/__tests__/mocks/db.mock';
import { PurchasableRewardViewMode } from '~/server/common/enums';
import {
  getPaginatedPurchasableRewards,
  purchasableRewardPurchase,
} from '~/server/services/purchasable-reward.service';
import { getUserPurchasedRewards } from '~/server/services/user.service';

// A cover a moderator set, later held for review. Every viewer of these surfaces is sent the same
// cover, so a csam or minor hold must drop it for all of them.
const cover = (needsReview: string | null) => ({
  id: 41,
  url: 'cover-key',
  userId: 7,
  nsfwLevel: 1,
  modelRestricted: false,
  needsReview,
  meta: null,
  metadata: null,
});

const reward = (needsReview: string | null) => ({
  id: 3,
  title: 'Reward',
  unitPrice: 100,
  usage: 'SingleUse',
  availableFrom: null,
  availableTo: null,
  availableCount: null,
  archived: false,
  codes: ['CODE-1', 'CODE-2'],
  coverImageId: 41,
  _count: { purchases: 0 },
  coverImage: cover(needsReview),
});

describe.each(['csam', 'minor'])('a cover held for %s', (hold) => {
  beforeEach(() => {
    paid();
  });

  it('is withheld from the reward list; a clean cover in the same page is kept', async () => {
    dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([
      reward(hold),
      { ...reward(null), id: 4 },
    ]);
    dbMock.dbRead.purchasableReward.count.mockResolvedValue(2);

    const { items } = await getPaginatedPurchasableRewards({
      mode: PurchasableRewardViewMode.Available,
    } as Parameters<typeof getPaginatedPurchasableRewards>[0]);

    expect(items.map((i) => [i.id, i.coverImage?.id ?? null])).toEqual([
      [3, null],
      [4, 41],
    ]);
  });

  it("is withheld from a user's purchases", async () => {
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      { code: 'A', meta: {}, purchasableReward: reward(hold) },
      { code: 'B', meta: {}, purchasableReward: reward(null) },
    ]);

    const purchases = await getUserPurchasedRewards({ userId: 9 });

    expect(purchases.map((p) => p.purchasableReward?.coverImage?.id ?? null)).toEqual([null, 41]);
  });

  it('is withheld from the purchase response', async () => {
    dbMock.dbRead.userPurchasedRewards.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.purchasableReward.findUniqueOrThrow.mockResolvedValue(reward(hold));
    dbMock.dbWrite.userPurchasedRewards.create.mockResolvedValue({
      code: 'CODE-1',
      meta: {},
      purchasableReward: reward(hold),
    });

    const record = await purchasableRewardPurchase({
      userId: 9,
      purchasableRewardId: 3,
      buzzType: 'yellow',
    } as Parameters<typeof purchasableRewardPurchase>[0]);

    expect(record.purchasableReward?.coverImage).toBeNull();
  });
});

it('keeps a clean cover on the purchase response', async () => {
  paid();
  dbMock.dbRead.userPurchasedRewards.findFirst.mockResolvedValue(null);
  dbMock.dbWrite.purchasableReward.findUniqueOrThrow.mockResolvedValue(reward(null));
  dbMock.dbWrite.userPurchasedRewards.create.mockResolvedValue({
    code: 'CODE-1',
    meta: {},
    purchasableReward: reward(null),
  });

  const record = await purchasableRewardPurchase({
    userId: 9,
    purchasableRewardId: 3,
    buzzType: 'yellow',
  } as Parameters<typeof purchasableRewardPurchase>[0]);

  expect(record.purchasableReward?.coverImage?.id).toBe(41);
});
