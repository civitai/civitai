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
  getPurchasableReward,
  purchasableRewardPurchase,
} from '~/server/services/purchasable-reward.service';
import { getSectionById, getShopSections } from '~/server/services/cosmetic-shop.service';
import { getUserPurchasedRewards } from '~/server/services/user.service';

// A cover a moderator set, later held for review.
const HELD = 41;
const CLEAN = 42;
const cover = (id: number, needsReview: string | null = id === HELD ? 'csam' : null) => ({
  id,
  url: 'cover-key',
  userId: 7,
  nsfwLevel: 1,
  modelRestricted: false,
  needsReview,
  meta: null,
  metadata: null,
});

const reward = (id: number, coverId: number) => ({
  id,
  title: 'Reward',
  unitPrice: 100,
  usage: 'SingleUse',
  availableFrom: null,
  availableTo: null,
  availableCount: null,
  archived: false,
  codes: ['CODE-1', 'CODE-2'],
  coverImageId: coverId,
  _count: { purchases: 0 },
  coverImage: cover(coverId),
});

// Every viewer of these surfaces is sent the same cover. Which covers pass the servable rule is
// the database's answer (stranger-cover-picker.pglite.test.ts): here only the clean one does.
describe('a cover the servable rule refuses', () => {
  beforeEach(() => {
    paid();
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: CLEAN }]);
  });

  it('is withheld from the reward list; a servable cover in the same page is kept', async () => {
    dbMock.dbRead.purchasableReward.findMany.mockResolvedValue([reward(3, HELD), reward(4, CLEAN)]);
    dbMock.dbRead.purchasableReward.count.mockResolvedValue(2);

    const { items } = await getPaginatedPurchasableRewards({
      mode: PurchasableRewardViewMode.Available,
    } as Parameters<typeof getPaginatedPurchasableRewards>[0]);

    expect(items.map((i) => [i.id, i.coverImage?.id ?? null])).toEqual([
      [3, null],
      [4, CLEAN],
    ]);
  });

  it("is withheld from a user's purchases", async () => {
    dbMock.dbRead.userPurchasedRewards.findMany.mockResolvedValue([
      { code: 'A', meta: {}, purchasableReward: reward(3, HELD) },
      { code: 'B', meta: {}, purchasableReward: reward(4, CLEAN) },
    ]);

    const purchases = await getUserPurchasedRewards({ userId: 9 });

    expect(purchases.map((p) => p.purchasableReward?.coverImage?.id ?? null)).toEqual([
      null,
      CLEAN,
    ]);
  });

  it.each([
    [HELD, null],
    [CLEAN, CLEAN],
  ])('cover %i on the purchase response is %s', async (coverId, expected) => {
    dbMock.dbRead.userPurchasedRewards.findFirst.mockResolvedValue(null);
    dbMock.dbWrite.purchasableReward.findUniqueOrThrow.mockResolvedValue(reward(3, coverId));
    dbMock.dbWrite.userPurchasedRewards.create.mockResolvedValue({
      code: 'CODE-1',
      meta: {},
      purchasableReward: reward(3, coverId),
    });

    const record = await purchasableRewardPurchase({
      userId: 9,
      purchasableRewardId: 3,
      buzzType: 'yellow',
    } as Parameters<typeof purchasableRewardPurchase>[0]);

    expect(record.purchasableReward?.coverImage?.id ?? null).toBe(expected);
  });
});

// The editor reads are moderator-only: a moderator keeps every hold but the csam one. A dropped
// cover is undefined so that saving the editor does not clear it.
describe.each([
  ['csam', undefined],
  ['minor', HELD],
  [null, HELD],
])('a moderator editor read of a cover held for %s', (hold, expected) => {
  it('getPurchasableReward', async () => {
    dbMock.dbRead.purchasableReward.findUniqueOrThrow.mockResolvedValue({
      ...reward(3, HELD),
      coverImage: cover(HELD, hold),
    });

    const data = await getPurchasableReward({ id: 3 });

    expect(data.coverImage?.id).toBe(expected);
  });

  it('getShopSections', async () => {
    dbMock.dbRead.cosmeticShopSection.findMany.mockResolvedValue([
      { id: 1, title: 'Section', image: cover(HELD, hold), _count: { items: 0 } },
    ]);

    const [section] = await getShopSections({});

    expect(section.image?.id).toBe(expected);
  });

  it('getSectionById', async () => {
    dbMock.dbRead.cosmeticShopSection.findUniqueOrThrow.mockResolvedValue({
      id: 1,
      title: 'Section',
      image: cover(HELD, hold),
      items: [],
    });

    const section = await getSectionById({ id: 1 });

    expect(section.image?.id).toBe(expected);
  });
});
