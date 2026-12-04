import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
const mockDbWrite = dbMock.dbWrite;

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockGetChallengeById, mockCloseCollection, mockRefund } = vi.hoisted(() => ({
  mockGetChallengeById: vi.fn(),
  mockCloseCollection: vi.fn().mockResolvedValue(undefined),
  mockRefund: vi.fn().mockResolvedValue({ refundedEntries: 0 }),
}));

vi.mock('~/server/games/daily-challenge/challenge-funding', () => ({
  buildWinnerPrizes: vi.fn(),
  chargeInitialPrize: vi.fn(),
  refundUserChallengeFunds: mockRefund,
}));
vi.mock('~/server/games/daily-challenge/challenge-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getChallengeById: mockGetChallengeById,
  closeChallengeCollection: mockCloseCollection,
}));
vi.mock('~/utils/logging', () => ({ createLogger: vi.fn(() => vi.fn()) }));

const { voidChallenge } = await import('~/server/services/challenge.service');
const { ChallengeSource, ChallengeStatus } = await import('~/shared/utils/prisma/enums');

type Status = (typeof ChallengeStatus)[keyof typeof ChallengeStatus];

// The void's claim runs its real SQL here; the challenge it read first is the mocked lookup.
let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ChallengeStatus" AS ENUM ('Scheduled', 'Active', 'Completing', 'Completed', 'Cancelled');
    CREATE TABLE "Challenge" (id int PRIMARY KEY, status "ChallengeStatus" NOT NULL, metadata jsonb);
  `);
});
afterAll(() => db.close());

async function challenge(status: Status, metadata: object | null = null, readStatus = status) {
  await db.query(`INSERT INTO "Challenge" VALUES (1, $1, $2)`, [
    status,
    metadata && JSON.stringify(metadata),
  ]);
  mockGetChallengeById.mockResolvedValue({
    id: 1,
    status: readStatus,
    collectionId: 100,
    source: ChallengeSource.User,
    createdById: 5,
    title: 'Test',
  });
}
const row = async () =>
  (
    await db.query<{ status: string; metadata: Record<string, unknown> | null }>(
      `SELECT status, metadata FROM "Challenge"`
    )
  ).rows[0];

describe('voidChallenge', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await db.exec(`TRUNCATE "Challenge"`);
    mockDbWrite.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
    mockRefund.mockResolvedValue({ refundedEntries: 0 });
    mockCloseCollection.mockResolvedValue(undefined);
    mockDbWrite.prize.updateMany.mockResolvedValue({ count: 0 });
  });

  it('cancels an Active challenge, records the refund, then refunds', async () => {
    await challenge(ChallengeStatus.Active, { completingClaimedAt: 'x' });

    expect(await voidChallenge(1)).toEqual({ success: true, voided: true });
    expect(await row()).toEqual({
      status: 'Cancelled',
      metadata: { completingClaimedAt: 'x', settlement: 'refund' },
    });
    expect(mockRefund).toHaveBeenCalledWith(1, 'void');
  });

  // A failed completion that already awarded prizes is reset to Active and can be voided; the pool
  // is refunded, so those prizes must stop being claimable.
  it('voids the unpaid prizes it awarded, so a refunded pool is not also claimed', async () => {
    await challenge(ChallengeStatus.Active);
    await voidChallenge(1);
    expect(mockDbWrite.prize.updateMany).toHaveBeenCalledWith({
      where: { sourceType: 'Challenge', sourceId: 1, claimedAt: null, voidedAt: null },
      data: { voidedAt: expect.any(Date) },
    });
  });

  it('refunds nothing once a completion recorded a payout and then crashed', async () => {
    // Paid, crashed before Completed, and reset to Active by the stuck-completion recovery.
    await challenge(ChallengeStatus.Active, { completingClaimedAt: 'x', settlement: 'payout' });

    await expect(voidChallenge(1)).rejects.toThrow(/already paid out.*contact an admin/i);
    expect(mockRefund).not.toHaveBeenCalled();
    expect(mockDbWrite.prize.updateMany).not.toHaveBeenCalled();
    expect((await row()).status).toBe('Active');
  });

  it('claim lost (completion cron or a concurrent void won): does NOT refund', async () => {
    // Read as Active, but the cron claimed it in the meantime.
    await challenge(ChallengeStatus.Completing, null, ChallengeStatus.Active);
    const res = await voidChallenge(1);
    // `voided: false` is what lets callers avoid reporting a refund that never happened.
    expect(res).toEqual({ success: true, voided: false });
    expect(mockRefund).not.toHaveBeenCalled();
    // The completion that won keeps the prizes it awarded.
    expect(mockDbWrite.prize.updateMany).not.toHaveBeenCalled();
  });

  it('retry on already-Cancelled: re-refunds (idempotent recovery)', async () => {
    await challenge(ChallengeStatus.Cancelled, { settlement: 'refund' });
    await voidChallenge(1);
    expect(mockRefund).toHaveBeenCalledWith(1, 'void');
  });

  it('rejects a Completed/Completing challenge (pool already paid out)', async () => {
    await challenge(ChallengeStatus.Completed);
    await expect(voidChallenge(1)).rejects.toThrow(/must be Active, Scheduled, or Cancelled/i);
    expect(mockRefund).not.toHaveBeenCalled();
  });
});
