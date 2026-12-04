import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ChallengeMetrics from '~/server/prom/challenge.metrics';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { parseChallengeMetadata } from '~/server/schema/challenge.schema';
import { isPrismaRawUniqueViolation } from '~/server/utils/errorHandling';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockRecordDivergence, mockRecordUnresolved } = vi.hoisted(() => ({
  mockRecordDivergence: vi.fn(),
  mockRecordUnresolved: vi.fn(),
}));
vi.mock('~/server/prom/challenge.metrics', async (importOriginal) => ({
  ...(await importOriginal<typeof ChallengeMetrics>()),
  recordChallengeWinnerPlaceDivergence: mockRecordDivergence,
  recordChallengeWinnerConflictUnresolved: mockRecordUnresolved,
}));

const {
  claimChallengeForCompletion,
  createChallengeWinners,
  isCompletionRetryDue,
  resetStuckCompletingChallenges,
} = await import('~/server/games/daily-challenge/challenge-helpers');

const SCHEMA = `
  CREATE TYPE "ChallengeStatus" AS ENUM ('Scheduled', 'Active', 'Completing', 'Completed', 'Cancelled');
  CREATE TABLE "Challenge" (id int PRIMARY KEY, status "ChallengeStatus" NOT NULL, metadata jsonb);
  CREATE TABLE "ChallengeWinner" (
    id serial PRIMARY KEY,
    "challengeId" int NOT NULL,
    "userId" int NOT NULL,
    "imageId" int,
    place int NOT NULL,
    "buzzAwarded" int NOT NULL,
    "pointsAwarded" int NOT NULL,
    reason text,
    "createdAt" timestamp NOT NULL DEFAULT now(),
    UNIQUE ("challengeId", "userId")
  );
`;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
});
afterAll(async () => {
  await h?.stop();
});
beforeEach(async () => {
  vi.clearAllMocks();
  // The code under test talks to dbWrite; here dbWrite is a real Prisma client on PGlite, with real
  // transactions and real unique-violation errors.
  dbMock.dbWrite.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
  dbMock.dbWrite.$transaction.mockImplementation(((fn: (tx: unknown) => unknown) =>
    h.prisma.$transaction((tx) => fn(tx) as never)) as never);
  await h.pg.exec(`TRUNCATE "Challenge", "ChallengeWinner" RESTART IDENTITY;`);
});

const challenge = (id: number, status: string, metadata: unknown) =>
  h.pg.query(`INSERT INTO "Challenge" (id, status, metadata) VALUES ($1, $2, $3)`, [
    id,
    status,
    metadata === undefined ? null : JSON.stringify(metadata),
  ]);
const row = async (id: number) =>
  (
    await h.pg.query<{ status: string; metadata: Record<string, unknown> }>(
      `SELECT status::text AS status, metadata FROM "Challenge" WHERE id = $1`,
      [id]
    )
  ).rows[0];
const winnerRows = async (challengeId: number) =>
  (
    await h.pg.query<{ userId: number; place: number }>(
      `SELECT "userId", place FROM "ChallengeWinner" WHERE "challengeId" = $1 ORDER BY place`,
      [challengeId]
    )
  ).rows;

describe('claimChallengeForCompletion counts attempts', () => {
  it.each([
    ['a missing count', {}, 1],
    ['a valid count', { completion: { attempts: 2, lastAttemptAt: 'x' } }, 3],
    ['a digits string', { completion: { attempts: '99999999999' } }, 1],
    ['a huge number', { completion: { attempts: 1e300 } }, 1001],
    ['a negative number', { completion: { attempts: -7 } }, 1],
    ['a non-object completion', { completion: 'x' }, 1],
  ])('%s claims and counts', async (_label, metadata, expected) => {
    await challenge(1, 'Active', metadata);

    const claimedAt = await claimChallengeForCompletion(1);

    const after = await row(1);
    expect(claimedAt).not.toBeNull();
    expect(after.status).toBe('Completing');
    expect(after.metadata.completingClaimedAt).toBe(claimedAt);
    expect(after.metadata.completion).toEqual({ attempts: expected, lastAttemptAt: claimedAt });
  });

  it('claims only an Active challenge', async () => {
    await challenge(1, 'Completing', {});
    expect(await claimChallengeForCompletion(1)).toBeNull();
  });

  it('writes a shape the metadata schema keeps, and a bad one costs only that key', async () => {
    await challenge(1, 'Active', { reviewedAt: 1753920000000 });
    await claimChallengeForCompletion(1);
    const parsed = parseChallengeMetadata((await row(1)).metadata);
    expect(parsed.completion?.attempts).toBe(1);
    expect(parsed.completingClaimedAt).toBeDefined();
    expect(parsed.reviewedAt).toBe(1753920000000);

    // Control: the wipe this guards against. Without `.catch` on the key, this parse returns {}.
    const bad = parseChallengeMetadata({
      reviewedAt: 1753920000000,
      completion: { attempts: 'two' },
    });
    expect(bad.completion).toBeUndefined();
    expect(bad.reviewedAt).toBe(1753920000000);
  });
});

describe('resetStuckCompletingChallenges backs off', () => {
  const T0 = Date.parse('2026-12-01T00:00:30Z');
  const claimed = (id: number, attempts: unknown, at = new Date(T0).toISOString()) =>
    challenge(id, 'Completing', {
      completingClaimedAt: at,
      completion: { attempts, lastAttemptAt: at },
    });

  it('releases a due claim, keeps one in backoff, and skips one that changed hands', async () => {
    await claimed(1, 1); // due after 40 min
    await claimed(2, 3); // due after 160 min
    await claimed(3, 'garbage'); // reads as attempt 1, so due
    await challenge(4, 'Completing', {}); // no stamp: left for a human

    const released = await resetStuckCompletingChallenges(T0 + 59 * 60 * 1000);

    expect(released).toBe(2);
    expect((await row(1)).status).toBe('Active');
    expect((await row(2)).status).toBe('Completing');
    expect((await row(3)).status).toBe('Active');
    expect((await row(4)).status).toBe('Completing');
  });

  it('a stamp that moved since the read is not released', async () => {
    await claimed(1, 1);
    // Another run re-claimed between the reset's read and its write: the guarded release misses.
    dbMock.dbWrite.$queryRaw.mockImplementationOnce((async () => [
      { id: 1, claimedAt: '2026-11-30T00:00:00.000Z', metadata: {} },
    ]) as never);

    expect(await resetStuckCompletingChallenges(T0 + 2 * 60 * 60 * 1000)).toBe(0);
    expect((await row(1)).status).toBe('Completing');
  });
});

// The schedule is the one civitai/civitai#3841's plan settled on (docs/features/challenge-platform.md,
// "Retry and alert").
describe('isCompletionRetryDue: the retry schedule on the hourly tick', () => {
  const H = 60 * 60 * 1000;
  // Simulates the job: on each tick the reset checks the claim, and a released challenge is claimed
  // again `offset` after the tick (the reset runs first, and the 5 slots can be busy).
  const gaps = (offsetMs: number) => {
    let attempts = 1;
    let stamp = offsetMs;
    const claims = [0];
    for (let tick = 1; tick <= 24 * 6; tick++) {
      if (isCompletionRetryDue(new Date(stamp).toISOString(), attempts, tick * H)) {
        attempts++;
        stamp = tick * H + offsetMs;
        claims.push(tick);
      }
    }
    return claims.slice(1, 9).map((c, i) => c - claims[i]);
  };

  it.each([0, 30_000, 15 * 60_000, 20 * 60_000])(
    'gives 1, 2, 3, 6, 11, 22, then 24h at a claim offset of %d ms',
    (offset) => {
      expect(gaps(offset)).toEqual([1, 2, 3, 6, 11, 22, 24, 24]);
    }
  );
});

describe('createChallengeWinners writes the podium whole or not at all', () => {
  const STAMP = '2026-12-01T00:00:30.000Z';
  const podium = [
    { userId: 10, imageId: 100, place: 1, buzzAwarded: 500, pointsAwarded: 30 },
    { userId: 11, imageId: 101, place: 2, buzzAwarded: 250, pointsAwarded: 20 },
    { userId: 12, imageId: 102, place: 3, buzzAwarded: 100, pointsAwarded: 10 },
  ];
  const holding = (id: number, stamp = STAMP) =>
    challenge(id, 'Completing', { completingClaimedAt: stamp });

  it('writes every row and reports each as freshly created', async () => {
    await holding(1);

    const result = await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: podium,
    });

    expect(result.written).toBe(true);
    expect(result.written && result.persisted.map((p) => [p.place, p.created])).toEqual([
      [1, true],
      [2, true],
      [3, true],
    ]);
    expect(await winnerRows(1)).toHaveLength(3);
    expect(mockRecordDivergence).not.toHaveBeenCalled();
    expect(mockRecordUnresolved).not.toHaveBeenCalled();
  });

  it('writes nothing for a run whose claim was taken over', async () => {
    await holding(1, '2026-12-01T01:00:00.000Z');

    const result = await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: podium,
    });

    expect(result).toEqual({ written: false, reason: 'claim-lost' });
    expect(await winnerRows(1)).toHaveLength(0);
  });

  it('a second run that picked different users cannot add a second podium', async () => {
    await holding(1);
    await createChallengeWinners({ challengeId: 1, claimedAt: STAMP, winners: podium.slice(0, 1) });

    const second = await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: [{ userId: 20, imageId: 200, place: 1, buzzAwarded: 500, pointsAwarded: 30 }],
    });

    expect(second).toEqual({ written: false, reason: 'winners-exist' });
    expect((await winnerRows(1)).map((w) => w.userId)).toEqual([10]);
  });

  it('a user named twice keeps the first row, and the second entry is paid at that place', async () => {
    await holding(1);

    const result = await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: [podium[0], { ...podium[1], userId: 10 }],
    });

    expect(result.written && result.persisted.map((p) => [p.place, p.created])).toEqual([
      [1, true],
      [1, false],
    ]);
    expect(mockRecordDivergence).toHaveBeenCalledWith({ field: 'both' });
    // A conflict the batch absorbed is resolved, not an unresolved money-path alert.
    expect(mockRecordUnresolved).not.toHaveBeenCalled();
  });

  it.each([
    ['place', { place: 2 }],
    ['prize', { buzzAwarded: 250 }],
  ] as const)('labels a %s-only divergence', async (field, change) => {
    await holding(1);

    await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: [podium[0], { ...podium[0], ...change }],
    });

    expect(mockRecordDivergence).toHaveBeenCalledWith({ field });
  });

  it('an identical repeat does not touch the divergence metric', async () => {
    await holding(1);

    await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: [podium[0], podium[0]],
    });

    expect(mockRecordDivergence).not.toHaveBeenCalled();
  });

  it('any other failure is rethrown and is not counted as an unresolved conflict', async () => {
    await holding(1);
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(new Error('connection reset'));

    await expect(
      createChallengeWinners({ challengeId: 1, claimedAt: STAMP, winners: podium })
    ).rejects.toThrow('connection reset');
    expect(mockRecordUnresolved).not.toHaveBeenCalled();
  });

  it('a unique key it cannot absorb writes no row at all and is counted', async () => {
    await holding(1);
    // An id sequence behind the table (a restore, a manual insert): the 2nd row's id is taken.
    await h.pg
      .exec(`INSERT INTO "ChallengeWinner" (id, "challengeId", "userId", place, "buzzAwarded", "pointsAwarded")
      VALUES (2, 99, 1, 1, 0, 0);`);

    const error = await createChallengeWinners({
      challengeId: 1,
      claimedAt: STAMP,
      winners: podium,
    }).catch((e: unknown) => e);
    await h.recover();

    // The primary-key collision specifically, as Prisma reports a raw-SQL unique violation.
    expect(isPrismaRawUniqueViolation(error)).toBe(true);

    expect(await winnerRows(1)).toHaveLength(0);
    expect(mockRecordUnresolved).toHaveBeenCalledTimes(1);
  });
});
