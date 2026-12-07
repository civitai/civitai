import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as PromClient from '~/server/prom/client';

const { mocks } = vi.hoisted(() => ({
  mocks: {
    sectionFindMany: vi.fn(),
    getBlockedPairIds: vi.fn(),
  },
}));

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  refundTransaction: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  queueImageSearchIndexUpdate: vi.fn(),
  enqueueImageIngestion: vi.fn(),
}));
// `importOriginal` keeps the rest of the module real: this suite's import graph
// reaches prom collectors it never names, and a hand-listed mock silently breaks
// the moment that graph grows.
vi.mock('~/server/prom/client', async (importOriginal) => ({
  ...(await importOriginal<typeof PromClient>()),
  dbReadFallbackCounter: { inc: vi.fn() },
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  getBlockedPairIds: mocks.getBlockedPairIds,
}));

import { PACK_FILTER_VALUE } from '~/server/schema/creator-shop.schema';
import {
  addShopItemToSection,
  getSectionById,
  getShopSectionsWithItems,
  upsertCosmeticShopSection,
} from '../cosmetic-shop.service';
import { LIVE_SELLER_SHOP_ITEM_WHERE } from '~/server/schema/creator-shop.schema';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { soldCountsFake } from '~/test-utils/soldCountsFake';
dbMock.dbRead.cosmeticShopSection.findMany.mockImplementation((...args: unknown[]) =>
  (mocks.sectionFindMany as (...a: unknown[]) => unknown)(...args)
);

// The regression this file pins: official shop items carry the listing mod's id
// in `addedById`, so viewer gating must key on `cosmetic.createdById` (null =
// official). Filtering on `addedById: null` blanked the shop for every
// non-mod viewer.
const officialItem = {
  createdAt: new Date(),
  shopItem: {
    id: 1,
    title: 'Official badge',
    // Listed by a moderator — addedById is NOT null for official items.
    addedById: 999,
    cosmetic: { id: 10, createdById: null },
    // The counter and the rows disagree on purpose: /shop must publish the row
    // count, never the stored counter.
    meta: { purchases: 2 },
  },
};

const sectionRow = {
  id: 5,
  title: 'Badges',
  description: null,
  placement: 1,
  meta: {},
  image: null,
  _count: { items: 1 },
  items: [officialItem],
};

// The section read, not the event-tag lookup that runs before it with no `items` select.
const mainSectionsCall = () =>
  mocks.sectionFindMany.mock.calls.find(([args]) => args?.select?.items)![0];
const capturedShopItemWhere = () => mainSectionsCall().select.items.where.shopItem;
// Packs have no cosmetic, so the viewer gating moved into an OR whose second
// branch carries every cosmetic condition. These read that branch, so the
// assertions below still describe the same rules.
const capturedCosmeticBranch = () => {
  const branches = capturedShopItemWhere().OR as Record<string, unknown>[];
  return branches.find((b) => 'cosmetic' in b);
};
const capturedCosmeticWhere = () =>
  capturedCosmeticBranch()?.cosmetic as Record<string, unknown> | undefined;
const capturedPackBranch = () =>
  (capturedShopItemWhere().OR as { cosmeticId?: null }[]).find((b) => 'cosmeticId' in b);

describe('getShopSectionsWithItems viewer gating', () => {
  beforeEach(() => {
    mocks.sectionFindMany.mockReset();
    mocks.sectionFindMany.mockResolvedValue([sectionRow]);
    mocks.getBlockedPairIds.mockReset();
    mocks.getBlockedPairIds.mockResolvedValue([]);
  });

  it('anonymous / non-mod without the flag: gates on cosmetic.createdById (never addedById) and still returns official items', async () => {
    const sections = await getShopSectionsWithItems({});

    const where = capturedShopItemWhere();
    // `type` excludes stickers until the flag is on; the createdById gate is
    // what this test is about.
    expect(capturedCosmeticWhere()).toMatchObject({ createdById: null });
    expect(where.status).toBe('Published');
    expect(where.archivedAt).toBeNull();
    expect(where.AND).toEqual([
      { OR: [{ availableTo: { gte: expect.any(Date) } }, { availableTo: null }] },
      LIVE_SELLER_SHOP_ITEM_WHERE,
    ]);
    // A pack has no cosmetic to gate on, so it rides its own branch.
    expect(capturedPackBranch()).toBeDefined();
    // The regression: official items have addedById set (the listing mod), so
    // this key must never appear in the viewer filter. The deleted-seller clause
    // reads addedById for packs only; that it keeps official items is pinned
    // against Postgres (live-seller-shop-item-where.pglite.test.ts).
    expect(JSON.stringify({ ...where, AND: undefined })).not.toContain('addedById');

    expect(sections).toHaveLength(1);
    expect(sections[0].items[0].shopItem.title).toBe('Official badge');
  });

  // Which images pass is the database's answer (stranger-cover-picker.pglite.test.ts).
  it('withholds a section image the servable rule refuses; a servable one is kept', async () => {
    const image = (id: number) => ({
      id,
      userId: 7,
      nsfwLevel: 1,
      modelRestricted: false,
      needsReview: null,
      meta: null,
      metadata: null,
    });
    dbMock.dbRead.$queryRaw.mockImplementation(soldCountsFake({}, () => [{ id: 42 }]));
    mocks.sectionFindMany.mockResolvedValue([
      { ...sectionRow, image: image(41) },
      { ...sectionRow, id: 6, image: image(42) },
    ]);
    const sections = await getShopSectionsWithItems({});
    expect(sections.map((s) => [s.id, s.image?.id ?? null])).toEqual([
      [5, null],
      [6, 42],
    ]);
  });

  it('serves the purchase rows as the sold count, not the meta counter', async () => {
    // Several items across two sections with distinct counts: one item alone
    // passes an impl that hands every item the first one's count.
    const withItem = (id: number) => ({
      ...officialItem,
      shopItem: { ...officialItem.shopItem, id },
    });
    mocks.sectionFindMany.mockResolvedValue([
      { ...sectionRow, items: [officialItem, withItem(2)] },
      { ...sectionRow, id: 6, items: [withItem(3)] },
    ]);
    dbMock.dbRead.$queryRaw.mockImplementation(soldCountsFake({ 1: 5, 2: 8, 3: 11 }));
    const sections = await getShopSectionsWithItems({});
    expect(
      sections.map((s) => s.items.map((i) => [i.shopItem.id, i.shopItem.meta.purchases]))
    ).toEqual([
      [
        [1, 5],
        [2, 8],
      ],
      [[3, 11]],
    ]);
    // Mocks ignore `select`, so only this sees a whole-table `_count` re-added here.
    expect(mainSectionsCall().select.items.select.shopItem.select._count).toBeUndefined();
  });

  it('non-mod with the creatorShop flag: creator items are not filtered out, status guard stays', async () => {
    await getShopSectionsWithItems({ creatorShopEnabled: true, stickersEnabled: true });

    const where = capturedShopItemWhere();
    expect(capturedCosmeticWhere()).toEqual({});
    expect(where.status).toBe('Published');
  });

  it('moderator: sees every status and creator items regardless of flag', async () => {
    await getShopSectionsWithItems({ isModerator: true, stickersEnabled: true });

    const where = capturedShopItemWhere();
    expect(capturedCosmeticWhere()).toEqual({});
    expect(where.status).toBeUndefined();
    expect(where.listed).toBeUndefined();
  });

  // What the clause keeps is pinned against Postgres in live-seller-shop-item-where.pglite.test.ts.
  it('leaves out items whose seller deleted their account, for everyone but moderators', async () => {
    await getShopSectionsWithItems({ creatorShopEnabled: true, userId: 5 });
    expect(capturedShopItemWhere().AND).toContainEqual(LIVE_SELLER_SHOP_ITEM_WHERE);

    mocks.sectionFindMany.mockClear();
    await getShopSectionsWithItems({ isModerator: true });
    expect(capturedShopItemWhere().AND).not.toContainEqual(LIVE_SELLER_SHOP_ITEM_WHERE);
  });

  it('moderator: expired items are filtered like everyone else', async () => {
    await getShopSectionsWithItems({ isModerator: true });

    expect(capturedShopItemWhere().AND).toEqual([
      { OR: [{ availableTo: { gte: expect.any(Date) } }, { availableTo: null }] },
    ]);
  });

  // Prisma DROPS an empty relation filter rather than reading it as "the
  // relation is set". At the top level of a `where` that is harmless (`1=1`),
  // but as an OR arm it erases the arm: `OR: [{ cosmeticId: null }, { cosmetic:
  // {} }]` compiles to `WHERE "cosmeticId" IS NULL` — packs only. Every
  // condition under `cosmetic` is conditional, so the arm empties out for any
  // viewer with stickers on and no type filter, which blanked /shop down to the
  // community hub for everyone, moderators included.
  it.each([
    ['creatorShop + stickers', { creatorShopEnabled: true, stickersEnabled: true }],
    [
      'moderator + stickers',
      { isModerator: true, creatorShopEnabled: true, stickersEnabled: true },
    ],
    ['stickers only', { stickersEnabled: true }],
    ['anonymous', {}],
  ])('the cosmetic arm still constrains something (%s)', async (_label, flags) => {
    await getShopSectionsWithItems(flags);

    const branch = capturedCosmeticBranch();
    const constraints = Object.keys({ ...branch, ...capturedCosmeticWhere() }).filter(
      (key) => key !== 'cosmetic'
    );
    expect(constraints.length).toBeGreaterThan(0);
  });

  it('asking for packs alone drops the cosmetic arm rather than leaving it unconstrained', async () => {
    await getShopSectionsWithItems({
      creatorShopEnabled: true,
      stickersEnabled: true,
      cosmeticTypes: [PACK_FILTER_VALUE],
    });

    expect(capturedCosmeticBranch()).toBeUndefined();
    expect(capturedPackBranch()).toBeDefined();
  });

  it('flagged viewer with blocks: creator items from blocked pairs are filtered, official items stay', async () => {
    mocks.getBlockedPairIds.mockResolvedValue([777]);

    await getShopSectionsWithItems({ creatorShopEnabled: true, userId: 1 });

    const where = capturedShopItemWhere();
    expect(capturedCosmeticWhere()?.OR).toEqual([
      { createdById: null },
      { createdById: { notIn: [777] } },
    ]);
  });

  it('signed-out viewer with the flag (the homepage block): creator items stay, no block lookup', async () => {
    await getShopSectionsWithItems({ creatorShopEnabled: true });

    expect(capturedCosmeticWhere()).not.toHaveProperty('createdById');
    expect(capturedShopItemWhere().status).toBe('Published');
    expect(mocks.getBlockedPairIds).not.toHaveBeenCalled();
  });

  it('skips the block lookup for anonymous, unflagged, and moderator viewers', async () => {
    await getShopSectionsWithItems({ creatorShopEnabled: true });
    await getShopSectionsWithItems({ userId: 1 });
    await getShopSectionsWithItems({ isModerator: true, creatorShopEnabled: true, userId: 1 });
    expect(mocks.getBlockedPairIds).not.toHaveBeenCalled();
  });

  it('drops sections whose items were entirely filtered out', async () => {
    mocks.sectionFindMany.mockResolvedValue([{ ...sectionRow, items: [] }]);

    const sections = await getShopSectionsWithItems({});
    expect(sections).toHaveLength(0);
  });

  it('keeps an item-less community-hub section (its feed loads separately)', async () => {
    mocks.sectionFindMany.mockResolvedValue([
      { ...sectionRow, items: [], meta: { communityHub: true } },
    ]);

    const sections = await getShopSectionsWithItems({ creatorShopEnabled: true });
    expect(sections).toHaveLength(1);
  });

  it('only queries hub sections for viewers with the creatorShop flag', async () => {
    await getShopSectionsWithItems({});
    expect(mainSectionsCall().where.OR).toEqual([{ items: { some: {} } }]);

    mocks.sectionFindMany.mockClear();
    mocks.sectionFindMany.mockResolvedValue([sectionRow]);
    await getShopSectionsWithItems({ creatorShopEnabled: true });
    expect(mainSectionsCall().where.OR).toEqual([
      { items: { some: {} } },
      { meta: { path: ['communityHub'], equals: true } },
    ]);
  });
});

/**
 * The moderator section editor's read. It serves `cosmeticShopItemSelect` with
 * the whole `meta`, so it needs the row-count overwrite — and its consumer
 * renders no sold count today, which is precisely why nothing else would notice
 * it being left out.
 */
describe('getSectionById serves the row count too', () => {
  it('reports the rows, not the counter, on the items it returns', async () => {
    dbMock.dbRead.cosmeticShopSection.findUniqueOrThrow.mockResolvedValue({
      id: 5,
      title: 'Badges',
      image: null,
      items: [
        { shopItem: { id: 74, meta: { purchases: 2 } } },
        { shopItem: { id: 75, meta: { purchases: 2 } } },
      ],
    });
    dbMock.dbRead.$queryRaw.mockImplementation(soldCountsFake({ 74: 5, 75: 9 }));

    const section = await getSectionById({ id: 5 }, { userId: 1, asOwner: true });

    expect(section.items.map((i) => i.shopItem.meta.purchases)).toEqual([5, 9]);
    expect(
      dbMock.dbRead.cosmeticShopSection.findUniqueOrThrow.mock.calls.at(-1)?.[0].select.items.select
        .shopItem.select._count
    ).toBeUndefined();
  });
});

// A mystery box listing has no cosmetic, so the section would render it as a pack, without the box's
// flag, region and event checks, from an edge-cached read.
describe('mystery box listings stay out of shop sections', () => {
  beforeEach(() => {
    mocks.sectionFindMany.mockReset();
    mocks.sectionFindMany.mockResolvedValue([sectionRow]);
    mocks.getBlockedPairIds.mockResolvedValue([]);
  });

  it.each([
    ['anonymous', {}],
    ['moderator', { isModerator: true, creatorShopEnabled: true }],
  ])('the pack branch excludes them (%s)', async (_label, flags) => {
    await getShopSectionsWithItems(flags);

    expect(capturedPackBranch()).toEqual({ cosmeticId: null, itemDefinitionId: null });
  });

  it('the editor refuses one before writing anything', async () => {
    dbMock.dbWrite.cosmeticShopItem.count.mockResolvedValueOnce(1);

    await expect(
      upsertCosmeticShopSection({
        id: 5,
        title: 'Boxes',
        items: [7, 2671],
        userId: 1,
        asOwner: true,
      })
    ).rejects.toThrow('Mystery box listings cannot be placed in a shop section');
    expect(dbMock.dbWrite.cosmeticShopItem.count).toHaveBeenLastCalledWith({
      where: { id: { in: [7, 2671] }, itemDefinitionId: { not: null } },
    });
    expect(dbMock.dbWrite.cosmeticShopSection.update).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.cosmeticShopSectionItem.deleteMany).not.toHaveBeenCalled();
  });

  it('the editor still saves a section of cosmetics (control)', async () => {
    dbMock.dbRead.cosmeticShopSection.findUniqueOrThrow.mockResolvedValue({ id: 5, items: [] });

    await upsertCosmeticShopSection({
      id: 5,
      title: 'Badges',
      items: [7],
      userId: 1,
      asOwner: true,
    });

    expect(dbMock.dbWrite.cosmeticShopSectionItem.deleteMany).toHaveBeenCalled();
  });
});

// The review drawer's picker reaches every item in the creator queue, including ones the section
// editor's search never offers: items still in review, creator packs, mystery boxes.
describe('adding one item to a section from the review drawer', () => {
  beforeEach(() => {
    dbMock.dbWrite.cosmeticShopItem.count.mockResolvedValue(0);
    dbMock.dbWrite.cosmeticShopItem.findMany.mockResolvedValue([]);
    dbMock.dbWrite.cosmeticShopSectionItem.findMany.mockResolvedValue([]);
    // The section editor's tests above write through it too.
    dbMock.dbWrite.$executeRaw.mockClear();
  });

  it.each([
    ['in review', { status: 'PendingReview', archivedAt: null }],
    ['archived', { status: 'Published', archivedAt: new Date() }],
  ])('refuses an item that is %s, writing nothing', async (_label, row) => {
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockResolvedValueOnce(row);

    await expect(addShopItemToSection({ shopItemId: 7, sectionId: 5 })).rejects.toThrow(
      'Only published items can be placed in a shop section'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses a creator cosmetic that is not published', async () => {
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockResolvedValueOnce({
      status: 'Published',
      archivedAt: null,
    });
    dbMock.dbWrite.cosmeticShopItem.findMany.mockResolvedValueOnce([{ title: 'Pumpkin hat' }]);

    await expect(addShopItemToSection({ shopItemId: 7, sectionId: 5 })).rejects.toThrow(
      'These creator items are not published: Pumpkin hat'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  // The mock returns rows whatever it is asked, so the rule is read off the query. An owner-only
  // item is published with no `sellableByOthers`; only a query naming that field could refuse it.
  it('does not ask whether a published owner-only item allows resale', async () => {
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockResolvedValueOnce({
      status: 'Published',
      archivedAt: null,
    });

    await addShopItemToSection({ shopItemId: 7, sectionId: 5 });

    expect(dbMock.dbWrite.cosmeticShopItem.findMany).toHaveBeenLastCalledWith({
      where: {
        id: { in: [7] },
        cosmetic: { createdById: { not: null } },
        status: { not: 'Published' },
      },
      select: { title: true },
    });
    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('refuses a mystery box', async () => {
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockResolvedValueOnce({
      status: 'Published',
      archivedAt: null,
    });
    dbMock.dbWrite.cosmeticShopItem.count.mockResolvedValueOnce(1);

    await expect(addShopItemToSection({ shopItemId: 7, sectionId: 5 })).rejects.toThrow(
      'Mystery box listings cannot be placed in a shop section'
    );
    expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it('places a published item the rules allow (control)', async () => {
    dbMock.dbWrite.cosmeticShopItem.findUnique.mockResolvedValueOnce({
      status: 'Published',
      archivedAt: null,
    });

    await addShopItemToSection({ shopItemId: 7, sectionId: 5 });

    expect(dbMock.dbWrite.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = dbMock.dbWrite.$executeRaw.mock.calls[0];
    expect(values).toEqual([5, 7, 5]);
    // Appended after the section's last index, and a second add of the same item is a no-op
    // rather than a unique-violation error.
    expect(strings.map((s: string) => s.replace(/\s+/g, ' ').trim())).toEqual([
      'INSERT INTO "CosmeticShopSectionItem" ("shopSectionId", "shopItemId", "index") SELECT',
      ',',
      ', COALESCE(MAX("index") + 1, 0) FROM "CosmeticShopSectionItem" WHERE "shopSectionId" =',
      'ON CONFLICT ("shopSectionId", "shopItemId") DO NOTHING',
    ]);
  });
});
