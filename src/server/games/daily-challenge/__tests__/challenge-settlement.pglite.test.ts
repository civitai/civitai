import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/logging.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { claimChallengeSettlement } from '~/server/games/daily-challenge/challenge-helpers';

/** The settlement claim's real SQL against an in-process Postgres. Ids and stamps are invented. */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SLOW = '2026-11-29T10:00:00.000Z';
const TAKEOVER = '2026-11-29T10:11:00.000Z';

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ChallengeStatus" AS ENUM ('Scheduled', 'Active', 'Completing', 'Completed', 'Cancelled');
    CREATE TABLE "Challenge" (id int PRIMARY KEY, status "ChallengeStatus" NOT NULL, metadata jsonb);
    CREATE TABLE "ChallengeWinner" (id serial PRIMARY KEY, "challengeId" int NOT NULL);
  `);
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.exec(`TRUNCATE "Challenge", "ChallengeWinner"`);
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
});

async function challenge(status: string, metadata: object | null) {
  await db.query(`INSERT INTO "Challenge" VALUES (1, $1, $2)`, [
    status,
    metadata && JSON.stringify(metadata),
  ]);
}
const settle = (claimedAt: string, kind: 'payout' | 'refund') =>
  claimChallengeSettlement({ challengeId: 1, claimedAt, kind });
const metadata = async () =>
  (await db.query<{ metadata: Record<string, unknown> }>(`SELECT metadata FROM "Challenge"`))
    .rows[0].metadata;

describe('claimChallengeSettlement', () => {
  it('records the first settlement and keeps the rest of the metadata', async () => {
    await challenge('Completing', { completingClaimedAt: SLOW, closeRefusals: 3 });

    expect(await settle(SLOW, 'payout')).toBe(true);
    expect(await metadata()).toEqual({
      completingClaimedAt: SLOW,
      closeRefusals: 3,
      settlement: 'payout',
    });
  });

  it('lets no run refund a challenge that recorded a payout', async () => {
    await challenge('Completing', { completingClaimedAt: SLOW });
    expect(await settle(SLOW, 'payout')).toBe(true);
    await db.query(`UPDATE "Challenge" SET metadata = metadata || $1`, [
      JSON.stringify({ completingClaimedAt: TAKEOVER }),
    ]);

    expect(await settle(TAKEOVER, 'refund')).toBe(false);
    expect((await metadata()).settlement).toBe('payout');
  });

  it('lets no run pay a challenge that recorded a refund', async () => {
    await challenge('Completing', { completingClaimedAt: TAKEOVER });
    expect(await settle(TAKEOVER, 'refund')).toBe(true);

    expect(await settle(TAKEOVER, 'payout')).toBe(false);
    expect((await metadata()).settlement).toBe('refund');
  });

  it('records nothing for a run whose claim was re-taken', async () => {
    await challenge('Completing', { completingClaimedAt: TAKEOVER });

    expect(await settle(SLOW, 'payout')).toBe(false);
    expect(await settle(SLOW, 'refund')).toBe(false);
    expect((await metadata()).settlement).toBeUndefined();
  });

  it('records no refund over winner rows a payout run left before it recorded', async () => {
    await challenge('Completing', { completingClaimedAt: TAKEOVER });
    await db.query(`INSERT INTO "ChallengeWinner" ("challengeId") VALUES (1)`);

    expect(await settle(TAKEOVER, 'refund')).toBe(false);
    expect(await settle(TAKEOVER, 'payout')).toBe(true);
  });

  it('finishes a recorded refund even after a stale run wrote winner rows', async () => {
    await challenge('Completing', { completingClaimedAt: TAKEOVER, settlement: 'refund' });
    await db.query(`INSERT INTO "ChallengeWinner" ("challengeId") VALUES (1)`);

    expect(await settle(TAKEOVER, 'refund')).toBe(true);
    expect(await settle(TAKEOVER, 'payout')).toBe(false);
  });

  it('lets a later run finish the settlement a crashed run recorded', async () => {
    await challenge('Completing', { completingClaimedAt: TAKEOVER, settlement: 'refund' });

    expect(await settle(TAKEOVER, 'refund')).toBe(true);
  });

  it.each(['Active', 'Completed'])('records nothing on a %s challenge', async (status) => {
    await challenge(status, { completingClaimedAt: SLOW });

    expect(await settle(SLOW, 'payout')).toBe(false);
    expect(await settle(SLOW, 'refund')).toBe(false);
    expect((await metadata()).settlement).toBeUndefined();
  });
});
