import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cosmeticShopNotifications } from '~/server/notifications/cosmetic-shop.notifications';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const TYPE = 'cosmetic-shop-item-added-to-section';
const SUBSCRIBER = 1;
const ITEM = 100;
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
      "archivedAt" timestamp(3), "itemDefinitionId" int
    );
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
}: Item) {
  await db.query(`INSERT INTO "Cosmetic" (id, data, type, "createdById") VALUES ($1, $2, $3, $4)`, [
    ITEM,
    JSON.stringify(data),
    type,
    createdById ?? null,
  ]);
  await db.query(
    `INSERT INTO "CosmeticShopItem" (id, "cosmeticId", "availableFrom", status, listed, "archivedAt", "itemDefinitionId")
     VALUES ($1, $1, $2, $3, $4, CASE WHEN $5 THEN now() END, $6)`,
    [ITEM, availableFrom ?? null, status, listed, archived, itemDefinitionId ?? null]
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

  it('skips event items, which the shop does not show', async () => {
    expect(await addAndRun({ data: { event: 'holiday2026', team: 'Blue' } })).toEqual([]);
  });

  it('skips unlisted and unpublished items', async () => {
    expect(await addAndRun({ listed: false })).toEqual([]);
    await db.exec(
      `DELETE FROM "CosmeticShopSectionItem"; DELETE FROM "CosmeticShopItem"; DELETE FROM "Cosmetic";`
    );
    expect(await addAndRun({ status: 'Draft' })).toEqual([]);
  });

  it('skips archived, creator-made, sticker and mystery-box items', async () => {
    for (const item of [
      { archived: true },
      { createdById: 7 },
      { type: 'Sticker' },
      { itemDefinitionId: 5 },
    ]) {
      await db.exec(
        `DELETE FROM "CosmeticShopSectionItem"; DELETE FROM "CosmeticShopItem"; DELETE FROM "Cosmetic";`
      );
      expect(await addAndRun(item)).toEqual([]);
    }
  });
});
