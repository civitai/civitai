import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hubPglite } from '../../../../test/hub-pglite';
import { sendDatesAsUtc } from '../utc';

/**
 * The hub pool against Postgres, with the process in a zone that is not UTC: a Date it writes and a
 * `timestamp` it reads are the UTC instant, as the main app writes and reads the same columns.
 */

const h = vi.hoisted(() => ({ db: { current: null as unknown } }));
vi.mock('$lib/server/db/db', () => ({
  get db() {
    if (!h.db.current) throw new Error('the pglite client was not installed for this test');
    return h.db.current;
  },
}));

const { createVerificationToken, consumeVerificationToken } = await import(
  '../../auth/email-tokens'
);

type Tables = {
  T: { at: Date | string };
  VerificationToken: { identifier: string; token: string; expires: Date | string };
};

const INSTANT = new Date('2026-12-09T16:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const zoneBefore = process.env.TZ;

let pglite: PGlite;

beforeAll(async () => {
  pglite = new PGlite();
  await pglite.exec(`
    CREATE TABLE "T" ("at" TIMESTAMP(3));
    CREATE TABLE "VerificationToken" (
      "identifier" TEXT NOT NULL, "token" TEXT NOT NULL UNIQUE, "expires" TIMESTAMP(3) NOT NULL
    );
  `);
});
afterAll(async () => {
  await pglite.close();
  process.env.TZ = zoneBefore;
});
beforeEach(() => sendDatesAsUtc());
afterEach(async () => {
  pg.defaults.parseInputDatesAsUTC = false;
  await pglite.exec(`DELETE FROM "T"; DELETE FROM "VerificationToken";`);
});

describe.each(['America/Denver', 'Asia/Tokyo'])('in %s', (zone) => {
  beforeAll(() => {
    process.env.TZ = zone;
  });

  it('runs in that zone', () => {
    expect(INSTANT.getTimezoneOffset()).not.toBe(0);
  });

  it('writes a Date as its UTC wall clock', async () => {
    await hubPglite<Tables>(pglite).insertInto('T').values({ at: INSTANT }).execute();
    const { rows } = await pglite.query<{ at: string }>(`SELECT "at"::text AS at FROM "T"`);
    expect(rows[0].at).toBe('2026-12-09 16:00:00');
  });

  it('reads a timestamp as the UTC instant it holds', async () => {
    await pglite.exec(`INSERT INTO "T" ("at") VALUES ('2026-12-09 16:00:00')`);
    const row = await hubPglite<Tables>(pglite)
      .selectFrom('T')
      .select('at')
      .executeTakeFirstOrThrow();
    expect((row.at as Date).getTime()).toBe(INSTANT.getTime());
  });

  it('compares a Date parameter against the UTC wall clock', async () => {
    await pglite.exec(`INSERT INTO "T" ("at") VALUES ('2026-12-09 16:00:00')`);
    const db = hubPglite<Tables>(pglite);
    const after = (at: Date) =>
      db
        .selectFrom('T')
        .select(sql<number>`1`.as('n'))
        .where('at', '>', at)
        .execute();
    expect(await after(new Date(INSTANT.getTime() - 60_000))).toHaveLength(1);
    expect(await after(new Date(INSTANT.getTime() + 60_000))).toHaveLength(0);
  });

  it('honors a magic-link token by the expiry the main app wrote', async () => {
    h.db.current = hubPglite(pglite);
    const raw = await createVerificationToken('fresh@example.com');
    expect(await consumeVerificationToken('fresh@example.com', raw)).toBe(true);

    // Rows written as UTC wall clock, one live for an hour and one an hour expired.
    const live = await createVerificationToken('live@example.com');
    const expired = await createVerificationToken('expired@example.com');
    const utcText = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z', '');
    await pglite.query(`UPDATE "VerificationToken" SET "expires" = $1 WHERE "identifier" = $2`, [
      utcText(Date.now() + HOUR),
      'live@example.com',
    ]);
    await pglite.query(`UPDATE "VerificationToken" SET "expires" = $1 WHERE "identifier" = $2`, [
      utcText(Date.now() - HOUR),
      'expired@example.com',
    ]);
    expect(await consumeVerificationToken('live@example.com', live)).toBe(true);
    expect(await consumeVerificationToken('expired@example.com', expired)).toBe(false);
  });

  // Positive controls: the same checks fail with pg's defaults in this zone.
  it("with pg's defaults, a Date is written in the process zone", async () => {
    pg.defaults.parseInputDatesAsUTC = false;
    await hubPglite<Tables>(pglite).insertInto('T').values({ at: INSTANT }).execute();
    const { rows } = await pglite.query<{ at: string }>(`SELECT "at"::text AS at FROM "T"`);
    expect(rows[0].at).not.toBe('2026-12-09 16:00:00');
  });

  it("with pg's parser, a timestamp reads in the process zone", async () => {
    await pglite.exec(`INSERT INTO "T" ("at") VALUES ('2026-12-09 16:00:00')`);
    const row = await hubPglite<Tables>(pglite, 'pg-default')
      .selectFrom('T')
      .select('at')
      .executeTakeFirstOrThrow();
    expect((row.at as Date).getTime()).not.toBe(INSTANT.getTime());
  });
});
