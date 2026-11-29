import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { annualBuzzDueSql } from '~/server/jobs/deliver-annual-sub-buzz';

/**
 * Which annual members the monthly Buzz job pays on a given day, run in an in-process Postgres.
 * Each member is paid on their period-start day, or on the month's last day when the month is
 * shorter than that day.
 */

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Product" (id text PRIMARY KEY, metadata jsonb);
    CREATE TABLE "Price" (id text PRIMARY KEY, "interval" text);
    CREATE TABLE "CustomerSubscription" (
      "userId" int, "productId" text, "priceId" text, status text,
      "currentPeriodStart" timestamp, "currentPeriodEnd" timestamp, "createdAt" timestamp
    );
    INSERT INTO "Product" VALUES ('gold', '{"monthlyBuzz": "50000"}');
    INSERT INTO "Product" VALUES ('free', '{}');
    INSERT INTO "Price" VALUES ('gold-year', 'year'), ('gold-month', 'month');
  `);
});

/** The members paid on `day` when each joined and started an annual period on `startDay` of `month`. */
async function paidOn(
  day: string,
  startDays: number[],
  month = '2025-01',
  { joinedAt = '10:00', runAt = '12:00' } = {}
) {
  await db.exec(`DELETE FROM "CustomerSubscription"`);
  for (const startDay of startDays) {
    const start = `${month}-${String(startDay).padStart(2, '0')} ${joinedAt}`;
    await db.query(
      `INSERT INTO "CustomerSubscription" VALUES ($1, 'gold', 'gold-year', 'active', $2, $2::timestamp + interval '2 years', $2)`,
      [startDay, start]
    );
  }
  const sql = Prisma.sql`
    SELECT cs."userId" FROM "CustomerSubscription" cs
    JOIN "Product" pr ON pr.id = cs."productId"
    JOIN "Price" p ON p.id = cs."priceId"
    WHERE ${annualBuzzDueSql(Prisma.sql`${`${day} ${runAt}`}::timestamp`)}
    ORDER BY 1
  `;
  const { rows } = await db.query<{ userId: number }>(sql.text, sql.values);
  return rows.map((r) => r.userId);
}

describe('annual membership Buzz', () => {
  it('pays a member who started on the 31st on the last day of a 30-day month', async () => {
    expect(await paidOn('2026-11-30', [30, 31])).toEqual([30, 31]);
  });

  it('pays members who started on the 29th-31st on the last day of February', async () => {
    expect(await paidOn('2026-02-28', [28, 29, 30, 31])).toEqual([28, 29, 30, 31]);
  });

  it('pays a member who joined on the 29th-31st in the short month right after', async () => {
    expect(await paidOn('2026-02-28', [29, 30, 31], '2026-01')).toEqual([29, 30, 31]);
    expect(await paidOn('2026-04-30', [31], '2026-03')).toEqual([31]);
  });

  // The job runs hourly and each member has one due day, so every run on that day must pay.
  it('pays a member who joined late in the day at an earlier run on their due day', async () => {
    const lateJoin = { joinedAt: '23:30', runAt: '23:00' };
    expect(await paidOn('2026-02-15', [15], '2026-01', lateJoin)).toEqual([15]);
    expect(await paidOn('2026-02-28', [31], '2026-01', lateJoin)).toEqual([31]);
  });

  it('pays nobody in the month they joined', async () => {
    expect(await paidOn('2026-01-31', [31], '2026-01')).toEqual([]);
  });

  // Controls: a short-month catch-up must not pay anyone early.
  it('pays nobody past their day before the month ends', async () => {
    expect(await paidOn('2026-11-29', [15, 30, 31])).toEqual([]);
  });

  it('pays a day-31 member only on the 31st of a 31-day month', async () => {
    expect(await paidOn('2026-12-30', [30, 31])).toEqual([30]);
    expect(await paidOn('2026-12-31', [30, 31])).toEqual([31]);
  });

  it('pays a mid-month member on their own day only', async () => {
    expect(await paidOn('2026-11-15', [15])).toEqual([15]);
    expect(await paidOn('2026-11-30', [15])).toEqual([]);
  });

  it('pays only an active annual member whose product grants Buzz and whose period has not ended', async () => {
    await db.exec(`
      DELETE FROM "CustomerSubscription";
      INSERT INTO "CustomerSubscription" VALUES
        (1, 'gold', 'gold-year', 'active', '2025-01-15', '2027-01-15', '2025-01-15'),
        (2, 'gold', 'gold-year', 'canceled', '2025-01-15', '2027-01-15', '2025-01-15'),
        (3, 'gold', 'gold-month', 'active', '2025-01-15', '2027-01-15', '2025-01-15'),
        (4, 'free', 'gold-year', 'active', '2025-01-15', '2027-01-15', '2025-01-15'),
        (5, 'gold', 'gold-year', 'active', '2025-01-15', '2026-11-15', '2025-01-15');
    `);
    const sql = Prisma.sql`
      SELECT cs."userId" FROM "CustomerSubscription" cs
      JOIN "Product" pr ON pr.id = cs."productId"
      JOIN "Price" p ON p.id = cs."priceId"
      WHERE ${annualBuzzDueSql(Prisma.sql`${'2026-11-15 12:00'}::timestamp`)}
    `;
    const { rows } = await db.query<{ userId: number }>(sql.text, sql.values);
    expect(rows.map((r) => r.userId)).toEqual([1]);
  });
});
