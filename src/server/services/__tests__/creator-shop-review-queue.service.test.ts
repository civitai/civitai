import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    shopItemFindMany: vi.fn(),
    shopItemCount: vi.fn(),
  },
}));

vi.mock('sharp', () => ({ default: vi.fn() }));
vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  refundTransaction: vi.fn(),
}));
vi.mock('~/server/services/creator-program.service', () => ({
  hasValidCreatorMembership: vi.fn(),
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));

import type { ReviewQueueFilters } from '~/server/schema/creator-shop.schema';
import {
  getReviewQueueCountsSchema,
  getReviewQueueSchema,
} from '~/server/schema/creator-shop.schema';
import {
  getCreatorShopReviewQueue,
  getCreatorShopReviewQueueCounts,
  reviewQueueOrder,
  reviewQueueWhere,
} from '../creator-shop.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

dbMock.dbRead.cosmeticShopItem.findMany.mockImplementation((...args: unknown[]) =>
  (mocks.shopItemFindMany as (...a: unknown[]) => unknown)(...args)
);
dbMock.dbRead.cosmeticShopItem.count.mockImplementation((...args: unknown[]) =>
  (mocks.shopItemCount as (...a: unknown[]) => unknown)(...args)
);

const itemRow = (id: number) => ({ id, title: `Item ${id}`, cosmeticId: id * 10, meta: {} });

const baseInput = getReviewQueueSchema.parse({});

const findManyArg = () =>
  mocks.shopItemFindMany.mock.calls[0][0] as {
    where: Record<string, unknown>;
    take?: number;
    skip?: number;
    orderBy: Record<string, unknown>[];
  };

describe('getCreatorShopReviewQueue', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.shopItemFindMany.mockResolvedValue([]);
    mocks.shopItemCount.mockResolvedValue(0);
  });

  it('defaults to oldest-first, the triage order', () => {
    // Guards the default at the schema, which is where the queue's order is
    // decided for any caller that omits `sort`.
    expect(baseInput.sort).toBe('oldest');
  });

  it('orders pending items by submission, oldest-first, with an id tiebreak', async () => {
    await getCreatorShopReviewQueue({ ...baseInput, status: 'PendingReview', sort: 'oldest' });
    expect(findManyArg().orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
  });

  it('orders pending items newest-first with an id tiebreak', async () => {
    await getCreatorShopReviewQueue({ ...baseInput, status: 'PendingReview', sort: 'newest' });
    expect(findManyArg().orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  // An item approved long after it was submitted (a re-review) belongs with this week's approvals.
  it('orders reviewed items by when they were reviewed', async () => {
    await getCreatorShopReviewQueue({ ...baseInput, status: 'Published', sort: 'newest' });
    expect(findManyArg().orderBy).toEqual([
      { reviewedAt: { sort: 'desc', nulls: 'last' } },
      { createdAt: 'desc' },
      { id: 'desc' },
    ]);
  });

  it('pages by skip/take and reports the page count from the total', async () => {
    mocks.shopItemFindMany.mockResolvedValue([itemRow(5), itemRow(6)]);
    mocks.shopItemCount.mockResolvedValue(7);

    const { items, totalItems, totalPages, currentPage } = await getCreatorShopReviewQueue({
      ...baseInput,
      limit: 2,
      page: 3,
    });

    const { take, skip } = findManyArg();
    expect({ take, skip }).toEqual({ take: 2, skip: 4 });
    expect(items.map((i) => i.id)).toEqual([5, 6]);
    expect({ totalItems, totalPages, currentPage }).toEqual({
      totalItems: 7,
      totalPages: 4,
      currentPage: 3,
    });
  });

  it('counts the same rows it lists', async () => {
    // A count taken over a wider filter than the list inflates totalPages, and
    // the extra pages come back empty.
    await getCreatorShopReviewQueue({
      ...baseInput,
      status: 'Published',
      userId: 42,
      cosmeticTypes: ['Badge'],
    });
    const { where } = findManyArg();
    expect(mocks.shopItemCount).toHaveBeenCalledWith({ where });
  });

  // A mystery box listing has no cosmetic and a moderator lister, the pack arm's exact shape.
  it('keeps mystery box listings out of the pack arm', async () => {
    await getCreatorShopReviewQueue(baseInput);
    const { where } = findManyArg();
    const arms = (where.OR ?? []) as Record<string, unknown>[];
    const packArm = arms.find((arm) => 'cosmeticId' in arm && arm.cosmeticId === null);
    expect(packArm).toBeDefined();
    expect(packArm).toMatchObject({ itemDefinitionId: null });
  });

  const armsOf = () => (findManyArg().where.OR ?? []) as Record<string, unknown>[];
  const mysteryArm = () =>
    armsOf().find((arm) => 'itemDefinition' in arm && !('cosmeticId' in arm));

  it("matches a creator's mystery packs by their box's seller, and only them under the filter", async () => {
    await getCreatorShopReviewQueue({ ...baseInput, cosmeticTypes: ['MysteryPack'], userId: 42 });
    expect(armsOf()).toEqual([
      {
        itemDefinition: { sellerId: 42 },
        status: { not: 'Archived' },
      },
    ]);
  });

  it('leaves mystery packs out when another type is picked', async () => {
    await getCreatorShopReviewQueue({ ...baseInput, cosmeticTypes: ['Pack', 'Badge'] });
    expect(mysteryArm()).toBeUndefined();
    expect(armsOf()).toHaveLength(2);
  });

  it('includes mystery packs in the unfiltered view', async () => {
    await getCreatorShopReviewQueue(baseInput);
    expect(mysteryArm()).toEqual({
      itemDefinition: { sellerId: { not: null } },
      status: { not: 'Archived' },
    });
    expect(armsOf()).toHaveLength(3);
  });

  it("filters mystery packs by their creator's username", async () => {
    await getCreatorShopReviewQueue({
      ...baseInput,
      cosmeticTypes: ['MysteryPack'],
      username: 'ann',
    });
    expect(mysteryArm()).toMatchObject({
      addedBy: { username: { contains: 'ann', mode: 'insensitive' } },
    });
  });

  it('shows a mystery pack on sale with an edit waiting in the PendingReview view', async () => {
    await getCreatorShopReviewQueue({
      ...baseInput,
      status: 'PendingReview',
      cosmeticTypes: ['MysteryPack', 'Pack'],
    });
    expect(mysteryArm()).toEqual({
      itemDefinition: { sellerId: { not: null } },
      OR: [
        { status: 'PendingReview' },
        { status: 'Published', itemDefinition: { revisions: { some: { status: 'pending' } } } },
      ],
    });
    // Every other arm keeps the plain status filter.
    for (const arm of armsOf().filter((arm) => arm !== mysteryArm()))
      expect(arm).toMatchObject({ status: 'PendingReview' });
  });
});

describe('getCreatorShopReviewQueueCounts', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.shopItemFindMany.mockResolvedValue([]);
    mocks.shopItemCount.mockResolvedValue(0);
  });

  const countWheres = () =>
    mocks.shopItemCount.mock.calls.map(([arg]) => (arg as { where: unknown }).where);

  // A tab or chip count taken over a different filter than the list shows a number the moderator
  // can never page through to.
  it('counts each tab and type chip over the same filter the list pages through', async () => {
    const filters = {
      query: '@ann',
      resale: 'ownerOnly',
      eventTags: 'tagged',
      quantity: 'limited',
    } as const;

    await getCreatorShopReviewQueue({
      ...baseInput,
      ...filters,
      status: 'Published',
      cosmeticTypes: ['Badge'],
    });
    const listWhere = findManyArg().where;
    mocks.shopItemCount.mockClear();

    await getCreatorShopReviewQueueCounts(
      getReviewQueueCountsSchema.parse({
        ...filters,
        status: 'Published',
        cosmeticTypes: ['Badge'],
        countTypes: ['Badge', 'Sticker'],
      })
    );
    const wheres = countWheres();
    // The Published tab (types as chosen) and the Badge chip (within Published) are the list's filter.
    expect(
      wheres.filter((where) => JSON.stringify(where) === JSON.stringify(listWhere))
    ).toHaveLength(2);
  });

  it('puts each count in its own tab and chip', async () => {
    const input = getReviewQueueCountsSchema.parse({
      status: 'Published',
      cosmeticTypes: ['Sticker'],
      countTypes: ['Badge', 'Pack'],
    });
    const { countTypes: _countTypes, ...filters } = input;
    const byFilter: [ReviewQueueFilters, number][] = [
      [{ ...filters, status: 'PendingReview' }, 1],
      [{ ...filters, status: 'RequestedChanges' }, 2],
      [{ ...filters, status: 'Published' }, 3],
      [{ ...filters, status: 'Rejected' }, 4],
      [{ ...filters, status: 'Archived' }, 5],
      [{ ...filters, status: undefined }, 6],
      [{ ...filters, cosmeticTypes: undefined }, 7],
      [{ ...filters, cosmeticTypes: ['Badge'] }, 8],
      [{ ...filters, cosmeticTypes: ['Pack'] }, 9],
    ];
    const valueOf = new Map(
      byFilter.map(([filter, value]) => [JSON.stringify(reviewQueueWhere(filter)), value])
    );
    expect(valueOf.size).toBe(byFilter.length);
    mocks.shopItemCount.mockImplementation(({ where }: { where: unknown }) =>
      Promise.resolve(valueOf.get(JSON.stringify(where)) ?? -1)
    );

    const counts = await getCreatorShopReviewQueueCounts(input);
    expect(counts.statuses).toEqual({
      PendingReview: 1,
      RequestedChanges: 2,
      Published: 3,
      Rejected: 4,
      Archived: 5,
      all: 6,
    });
    expect(counts.allTypes).toBe(7);
    expect(counts.types).toEqual({ Badge: 8, Pack: 9 });
  });
});

describe('review queue search', () => {
  beforeEach(() => {
    Object.values(mocks).forEach((m) => m.mockReset());
    mocks.shopItemFindMany.mockResolvedValue([]);
    mocks.shopItemCount.mockResolvedValue(0);
  });

  it('finds an item by its id', async () => {
    await getCreatorShopReviewQueue(getReviewQueueSchema.parse({ query: '#3120' }));
    const { where } = findManyArg();
    expect(where.AND).toEqual([
      expect.objectContaining({ OR: expect.arrayContaining([{ id: 3120 }]) }),
    ]);
  });

  it('finds an item by its description, cosmetic name or a tag', async () => {
    await getCreatorShopReviewQueue(getReviewQueueSchema.parse({ query: 'Halloween' }));
    const { where } = findManyArg();
    expect(where.AND).toEqual([
      expect.objectContaining({
        OR: expect.arrayContaining([
          { description: { contains: 'Halloween', mode: 'insensitive' } },
          { cosmetic: { name: { contains: 'Halloween', mode: 'insensitive' } } },
          { eventTags: { has: 'halloween' } },
        ]),
      }),
    ]);
    // Each row shows its tags, and the tag filter chips read them.
    expect((findManyArg() as { select?: { eventTags?: boolean } }).select?.eventTags).toBe(true);
  });

  it('narrows every arm to the creator for an @ search', async () => {
    await getCreatorShopReviewQueue(getReviewQueueSchema.parse({ query: '@ann' }));
    const arms = (findManyArg().where.OR ?? []) as Record<string, unknown>[];
    expect(arms).toHaveLength(3);
    for (const arm of arms) expect(JSON.stringify(arm)).toContain('"contains":"ann"');
    expect(findManyArg().where.AND).toBeUndefined();
  });
});

describe('reviewQueueOrder', () => {
  it('orders All by submission, so unreviewed items are not pushed behind reviewed ones', () => {
    // The All tab sends no status.
    expect(reviewQueueOrder('oldest', undefined)[0]).toEqual({ createdAt: 'asc' });
    expect(reviewQueueOrder('oldest', 'PendingReview')[0]).toEqual({ createdAt: 'asc' });
  });

  it('orders a reviewed tab by when each item was reviewed', () => {
    expect(reviewQueueOrder('oldest', 'Published')[0]).toEqual({
      reviewedAt: { sort: 'asc', nulls: 'last' },
    });
  });
});
