import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { LIVE_SELLER_SHOP_ITEM_WHERE } from '~/server/schema/creator-shop.schema';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// Runs the where clause the shop applies against Postgres, so which items a deleted seller
// takes off sale is the query's answer, not a fake's (hq:creator_shop_keeps_t91v).
let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const LIVE = 1;
const DELETED = 2;
const MOD = 3;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3));
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, "createdById" int REFERENCES "User"(id));
    CREATE TABLE "CosmeticShopItem" (
      id int PRIMARY KEY, "cosmeticId" int REFERENCES "Cosmetic"(id), "addedById" int REFERENCES "User"(id)
    );
    CREATE TABLE "CosmeticShopItemCosmetic" (
      "shopItemId" int REFERENCES "CosmeticShopItem"(id), "cosmeticId" int REFERENCES "Cosmetic"(id)
    );
    INSERT INTO "User" VALUES (${LIVE}, NULL), (${DELETED}, '2026-11-18'), (${MOD}, NULL);
    INSERT INTO "Cosmetic" VALUES (10, NULL), (11, ${LIVE}), (12, ${DELETED});
    INSERT INTO "CosmeticShopItem" VALUES
      (1, 10, ${MOD}),      -- official item, listed by a moderator
      (2, 11, ${LIVE}),     -- a live creator's item
      (3, 12, ${DELETED}),  -- a deleted creator's item
      (4, NULL, ${LIVE}),   -- a live creator's pack
      (5, NULL, ${DELETED}),-- a deleted creator's pack
      (6, NULL, NULL),      -- a pack with no lister on record
      (7, 10, ${DELETED}),  -- official item listed by a moderator who has since left
      (8, NULL, ${LIVE}),   -- a live creator's pack holding a deleted creator's cosmetic
      (9, NULL, ${LIVE});   -- a live creator's pack of official and live creators' cosmetics
    INSERT INTO "CosmeticShopItemCosmetic" VALUES (8, 11), (8, 12), (9, 10), (9, 11);
  `);
});
afterAll(() => h?.stop());

const onSale = async () =>
  (
    await h.prisma.cosmeticShopItem.findMany({
      where: LIVE_SELLER_SHOP_ITEM_WHERE,
      select: { id: true },
      orderBy: { id: 'asc' },
    })
  ).map((i) => i.id);

describe('LIVE_SELLER_SHOP_ITEM_WHERE', () => {
  it("takes a deleted seller's items and packs, and packs paying a deleted member creator, off sale; keeps the rest", async () => {
    expect(await onSale()).toEqual([1, 2, 4, 6, 7, 9]);
  });

  it('puts them back when the seller is no longer deleted', async () => {
    await h.pg.exec(`UPDATE "User" SET "deletedAt" = NULL WHERE id = ${DELETED}`);
    try {
      expect(await onSale()).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      await h.pg.exec(`UPDATE "User" SET "deletedAt" = '2026-11-18' WHERE id = ${DELETED}`);
    }
  });
});
