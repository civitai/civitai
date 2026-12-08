import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cosmeticShopNotifications } from '~/server/notifications/cosmetic-shop.notifications';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const TYPE = 'cosmetic-shop-item-added-to-section';
const SUBSCRIBER = 1;
const ITEM = 100;
const LISTER = 7;
const GONE = 8;
const LAST_SENT = new Date(Date.now() - 60 * 60 * 1000).toISOString();

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, data jsonb, type text NOT NULL DEFAULT 'ContentDecoration', "createdById" int
    );
    CREATE TABLE "CosmeticShopItem" (
      id int PRIMARY KEY, "cosmeticId" int, "availableFrom" timestamp(3), "availableTo" timestamp(3),
      status text NOT NULL DEFAULT 'Published', listed boolean NOT NULL DEFAULT true,
      "archivedAt" timestamp(3), "itemDefinitionId" int, "addedById" int
    );
    CREATE TABLE "User" (id int PRIMARY KEY, "deletedAt" timestamp(3));
    INSERT INTO "User" VALUES (${LISTER}, NULL), (${GONE}, '2026-11-18');
    CREATE TABLE "CosmeticShopSection" (id int PRIMARY KEY, published boolean NOT NULL);
    CREATE TABLE "CosmeticShopSectionItem" (
      "shopItemId" int, "shopSectionId" int, "createdAt" timestamp(3) NOT NULL DEFAULT now()
    );
    CREATE TABLE "UserNotificationSettings" ("userId" int, type text);
    INSERT INTO "CosmeticShopSection" VALUES (1, true);
    INSERT INTO "UserNotificationSettings" VALUES (${SUBSCRIBER}, '${TYPE}');
  `);
});
afterAll(() => db.close());
beforeEach(() =>
  db.exec(
    `DELETE FROM "CosmeticShopSectionItem"; DELETE FROM "CosmeticShopItem"; DELETE FROM "Cosmetic";`
  )
);

type Item = {
  availableFrom?: string;
  addedAt?: string;
  data?: object;
  status?: string;
  listed?: boolean;
  archived?: boolean;
  itemDefinitionId?: number;
  type?: string;
  createdById?: number;
  /** A pack: no cosmetic of its own, listed by this user. */
  packBy?: number;
};

async function addAndRun({
  availableFrom,
  addedAt,
  data = {},
  status = 'Published',
  listed = true,
  archived = false,
  itemDefinitionId,
  type = 'ContentDecoration',
  createdById,
  packBy,
}: Item) {
  if (!packBy)
    await db.query(
      `INSERT INTO "Cosmetic" (id, data, type, "createdById") VALUES ($1, $2, $3, $4)`,
      [ITEM, JSON.stringify(data), type, createdById ?? null]
    );
  await db.query(
    `INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "availableFrom", status, listed, "archivedAt", "itemDefinitionId", "addedById")
     VALUES ($1, $7, $2, $3, $4, CASE WHEN $5 THEN now() END, $6, $8)`,
    [
      ITEM,
      availableFrom ?? null,
      status,
      listed,
      archived,
      itemDefinitionId ?? null,
      packBy ? null : ITEM,
      packBy ?? null,
    ]
  );
  await db.query(
    `INSERT INTO "CosmeticShopSectionItem" ("shopItemId", "shopSectionId", "createdAt") VALUES ($1, 1, COALESCE($2::timestamp, now()))`,
    [ITEM, addedAt ?? null]
  );
  const query = await cosmeticShopNotifications[TYPE].prepareQuery!({
    lastSent: LAST_SENT,
  } as never);
  const { rows } = await db.query<{ key: string; userId: number }>(query as string);
  return rows.map((r) => [r.key, r.userId]);
}

const notified = [[`${TYPE}:${ITEM}`, SUBSCRIBER]];
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

describe(TYPE, () => {
  it('notifies for an item added now whose availableFrom is already past', async () => {
    expect(await addAndRun({ availableFrom: daysAgo(7) })).toEqual(notified);
  });

  it('notifies for an item added now with no availableFrom', async () => {
    expect(await addAndRun({})).toEqual(notified);
  });

  it('waits for an item whose availableFrom is still in the future', async () => {
    expect(
      await addAndRun({ availableFrom: new Date(Date.now() + 86_400_000).toISOString() })
    ).toEqual([]);
  });

  it('does not re-notify an item added before lastSent', async () => {
    expect(await addAndRun({ availableFrom: daysAgo(7), addedAt: daysAgo(2) })).toEqual([]);
  });

  it('notifies when an item added earlier reaches its availableFrom', async () => {
    const halfAnHourAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    expect(await addAndRun({ availableFrom: halfAnHourAgo, addedAt: daysAgo(2) })).toEqual(
      notified
    );
  });

  // The alert announces only what /shop shows a shopper without the creatorShop or stickers flag
  // (civitai/civitai#11044): its link points there.
  it.each<[string, Item]>([
    ['event item', { data: { event: 'holiday2026', team: 'Blue' } }],
    ['unlisted', { listed: false }],
    ['draft', { status: 'Draft' }],
    ['archived', { archived: true }],
    ['creator-made', { createdById: 7 }],
    ['sticker', { type: 'Sticker' }],
    ['mystery box', { itemDefinitionId: 5 }],
    // Off sale like its items (LIVE_SELLER_SHOP_ITEM_WHERE), so not announced.
    ["deleted lister's pack", { packBy: GONE }],
  ])('skips a %s item', async (_, item) => {
    expect(await addAndRun(item)).toEqual([]);
  });

  it('notifies for a pack whose lister is still here', async () => {
    expect(await addAndRun({ packBy: LISTER })).toEqual(notified);
  });
});
