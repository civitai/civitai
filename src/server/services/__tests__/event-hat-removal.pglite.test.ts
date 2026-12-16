import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { takeOffEventHats } from '~/server/services/event-hat-removal.sql';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

const ME = 1;
const OTHER = 2;
// Cosmetics: 10 and 11 are this event's hats, 20 another event's hat, 30 a frame.
const COSMETICS = [
  [10, 'ContentDecoration', { event: 'party' }],
  [11, 'ContentDecoration', { event: 'party' }],
  [20, 'ContentDecoration', { event: 'other' }],
  [30, 'ContentDecoration', {}],
] as const;

type Row = {
  userId: number;
  cosmeticId: number;
  claimKey: string;
  equippedToId: number | null;
  equippedToType: string | null;
};

const HOLDINGS: Row[] = [
  { userId: ME, cosmeticId: 10, claimKey: 'a', equippedToId: 100, equippedToType: 'Image' },
  { userId: ME, cosmeticId: 10, claimKey: 'b', equippedToId: 7, equippedToType: 'Model' },
  { userId: ME, cosmeticId: 11, claimKey: 'static', equippedToId: null, equippedToType: null },
  { userId: ME, cosmeticId: 20, claimKey: 'static', equippedToId: 101, equippedToType: 'Image' },
  { userId: ME, cosmeticId: 30, claimKey: 'static', equippedToId: 102, equippedToType: 'Image' },
  { userId: OTHER, cosmeticId: 10, claimKey: 'a', equippedToId: 200, equippedToType: 'Image' },
];

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "CosmeticType" AS ENUM ('ContentDecoration', 'Badge');
    CREATE TYPE "CosmeticEntity" AS ENUM ('Image', 'Model', 'Article', 'Post');
    CREATE TABLE "Cosmetic" (id int PRIMARY KEY, type "CosmeticType" NOT NULL, data jsonb);
    CREATE TABLE "UserCosmetic" (
      "userId" int NOT NULL,
      "cosmeticId" int NOT NULL REFERENCES "Cosmetic"(id),
      "claimKey" text NOT NULL DEFAULT 'static',
      "equippedToId" int,
      "equippedToType" "CosmeticEntity",
      "equippedAt" timestamp(3),
      PRIMARY KEY ("userId", "cosmeticId", "claimKey")
    );
  `);
  for (const [id, type, data] of COSMETICS)
    await h.pg.query(`INSERT INTO "Cosmetic" VALUES ($1, $2, $3)`, [
      id,
      type,
      JSON.stringify(data),
    ]);
});
afterAll(() => h?.stop());

beforeEach(async () => {
  await h.pg.exec(`DELETE FROM "UserCosmetic"`);
  for (const r of HOLDINGS)
    await h.pg.query(
      `INSERT INTO "UserCosmetic" VALUES ($1, $2, $3, $4, $5, CASE WHEN $4::int IS NULL THEN NULL ELSE now() END)`,
      [r.userId, r.cosmeticId, r.claimKey, r.equippedToId, r.equippedToType]
    );
});

async function worn() {
  const { rows } = await h.pg.query<Row>(
    `SELECT "userId", "cosmeticId", "claimKey", "equippedToId", "equippedToType"::text AS "equippedToType"
     FROM "UserCosmetic" WHERE "equippedToId" IS NOT NULL ORDER BY "userId", "cosmeticId", "claimKey"`
  );
  return rows;
}

describe('takeOffEventHats', () => {
  it("takes off only the caller's hats of that event, and says where each was", async () => {
    const takenOff = await takeOffEventHats(h.prisma, { userId: ME, event: 'party' });

    expect(takenOff.map((t) => `${t.userId}:${t.equippedToType}:${t.equippedToId}`).sort()).toEqual(
      ['1:Image:100', '1:Model:7']
    );
    // Another event's hat, a non-hat decoration and another user's hat of this event stay on.
    expect(await worn()).toEqual([
      {
        userId: ME,
        cosmeticId: 20,
        claimKey: 'static',
        equippedToId: 101,
        equippedToType: 'Image',
      },
      {
        userId: ME,
        cosmeticId: 30,
        claimKey: 'static',
        equippedToId: 102,
        equippedToType: 'Image',
      },
      { userId: OTHER, cosmeticId: 10, claimKey: 'a', equippedToId: 200, equippedToType: 'Image' },
    ]);
  });

  it('takes off nothing when the caller wears none of that event', async () => {
    expect(await takeOffEventHats(h.prisma, { userId: OTHER, event: 'other' })).toEqual([]);
    expect(await worn()).toHaveLength(5);
  });
});
