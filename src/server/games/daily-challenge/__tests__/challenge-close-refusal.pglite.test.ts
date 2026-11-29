import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/** The refused-close counter's real SQL against an in-process Postgres. Ids are invented. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { CLOSE_REFUSAL_CAP, countCloseRefusal } = await import(
  '~/server/games/daily-challenge/challenge-sendable-field'
);

const HOUR = 60 * 60 * 1000;
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(
    `CREATE TABLE "Challenge" (id int PRIMARY KEY, metadata jsonb, "endsAt" timestamp(3));`
  );
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`TRUNCATE "Challenge"`);
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
});

async function challenge(metadata: object | null, endedAgoMs: number) {
  await db.query(`INSERT INTO "Challenge" VALUES (1, $1, $2)`, [
    metadata && JSON.stringify(metadata),
    new Date(Date.now() - endedAgoMs),
  ]);
}

describe('countCloseRefusal', () => {
  it('counts from nothing and keeps the rest of the metadata', async () => {
    await challenge({ completingClaimedAt: 'x' }, HOUR);

    expect(await countCloseRefusal(1)).toEqual({ refusals: 1, capped: false });
    const { rows } = await db.query<{ metadata: object }>(`SELECT metadata FROM "Challenge"`);
    expect(rows[0].metadata).toEqual({ completingClaimedAt: 'x', closeRefusals: 1 });
  });

  it('still refuses on the refusal before the cap, and stops at the cap', async () => {
    await challenge({ closeRefusals: CLOSE_REFUSAL_CAP - 2 }, HOUR);

    expect(await countCloseRefusal(1)).toEqual({ refusals: CLOSE_REFUSAL_CAP - 1, capped: false });
    expect(await countCloseRefusal(1)).toEqual({ refusals: CLOSE_REFUSAL_CAP, capped: true });
  });

  it('stops a day past the end with no counter yet, pinning the count at the cap', async () => {
    await challenge(null, 25 * HOUR);

    expect(await countCloseRefusal(1)).toEqual({ refusals: CLOSE_REFUSAL_CAP, capped: true });
  });
});
