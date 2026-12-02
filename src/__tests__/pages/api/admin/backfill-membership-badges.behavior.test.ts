import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { membershipCosmeticsForBackfillSql } from '~/server/api-routes/admin/backfill-membership-badges';

/** Which membership cosmetics the admin backfill lists, run in an in-process Postgres. */

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Product" (id text PRIMARY KEY, metadata jsonb);
    CREATE TABLE "Cosmetic" (
      id int PRIMARY KEY, name text, "productId" text, type text,
      "availableStart" timestamp, "availableEnd" timestamp
    );
    INSERT INTO "Product" VALUES ('gold', '{"monthlyBuzz": "50000"}');
    -- Monthly badges open and close at a time of day, with a gap between one month's and the next.
    INSERT INTO "Cosmetic" VALUES
      (901, 'November', 'gold', 'Badge', '2026-11-01 07:00', '2026-11-30 08:00'),
      (902, 'December', 'gold', 'Badge', '2026-12-01 08:00', '2026-12-31 08:00'),
      -- Opens at midnight the day after the 1st: not live on the 1st itself.
      (903, 'Next day', 'gold', 'Badge', '2026-12-02 00:00', '2026-12-31 23:59');
  `);
});

async function listedAt(now: string, cosmeticIds: number[] = []) {
  const sql = membershipCosmeticsForBackfillSql(cosmeticIds, new Date(now));
  const { rows } = await db.query<{ id: number }>(sql.text, sql.values);
  return rows.map((r) => r.id);
}

describe('admin membership badge backfill', () => {
  it("lists the month's badge on the 1st before its window opens", async () => {
    expect(await listedAt('2026-12-01T01:00Z')).toEqual([902]);
  });

  it("lists the month's badge on its last day after its window closes", async () => {
    expect(await listedAt('2026-11-30T10:00Z')).toEqual([901]);
  });

  it("lists the month's badge mid-month", async () => {
    expect(await listedAt('2026-11-15T12:00Z')).toEqual([901]);
  });

  it('lists the given ids regardless of date', async () => {
    expect(await listedAt('2026-12-15T12:00Z', [901])).toEqual([901]);
  });
});
