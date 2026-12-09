import { BuzzApiError } from '@civitai/buzz';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { TRPCError } from '@trpc/server';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { loggingMock } from '~/__tests__/mocks/logging.mock';

// Verifies chargeEntryFees' two-leg (house + pool) charging and its NO-REFUND partial-failure
// contract: the buzz ledger keeps a refunded externalTransactionId occupied, so refunding a
// leg would make a later retry treat it as "already paid" and commit the entry for free. chargeEntryFees must therefore never refund; it partitions images
// into fully-paid (committable) and unpaid, and half-paid images self-heal on retry.

const {
  mockCreateBuzzTransaction,
  mockCreateBuzzTransactionMany,
  mockGetMultiAccountTransactionsByPrefix,
  mockGetTransactionByExternalId,
  mockRefundMultiAccountTransaction,
  mockRefundTransaction,
} = vi.hoisted(() => ({
  mockCreateBuzzTransaction: vi.fn(),
  mockCreateBuzzTransactionMany: vi.fn(),
  mockGetMultiAccountTransactionsByPrefix: vi.fn(),
  mockGetTransactionByExternalId: vi.fn(),
  mockRefundMultiAccountTransaction: vi.fn().mockResolvedValue({ refundedTransactions: [] }),
  mockRefundTransaction: vi.fn(),
}));
const mockChallengeFindUnique = dbMock.dbRead.challenge.findUnique;
const mockCollectionItemCount = dbMock.dbRead.collectionItem.count;
// The paid-entry record and the prizePool credit are one statement on the primary.
const pg = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg.db);
  return { kyselyRead: db, kyselyWrite: db };
});
beforeAll(async () => {
  pg.db = new PGlite();
  await pg.db.exec(`
    CREATE TABLE "Challenge" (id int PRIMARY KEY, "prizePool" int NOT NULL DEFAULT 0);
    CREATE TABLE "CollectionItem" (id serial PRIMARY KEY, "collectionId" int, "imageId" int);
  `);
  await pg.db.exec(
    readFileSync(
      path.resolve(
        __dirname,
        '../../../../packages/civitai-db-schema/prisma/migrations/20280113120000_challenge_entry_fee/migration.sql'
      ),
      'utf8'
    )
  );
}, 60_000);
const prizePool = async () =>
  (await pg.db.query<{ prizePool: number }>(`SELECT "prizePool" FROM "Challenge"`)).rows[0]
    .prizePool;
const mockLogToAxiom = loggingMock.logToAxiom;

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: mockCreateBuzzTransaction,
  createBuzzTransactionMany: mockCreateBuzzTransactionMany,
  getMultiAccountTransactionsByPrefix: mockGetMultiAccountTransactionsByPrefix,
  getTransactionByExternalId: mockGetTransactionByExternalId,
  refundMultiAccountTransaction: mockRefundMultiAccountTransaction,
  refundTransaction: mockRefundTransaction,
}));

const {
  chargeEntryFees,
  chargeInitialPrize,
  refundUserChallengeFunds,
  buildWinnerPrizes,
  reportPoolFundingShortfall,
} = await import('./challenge-funding');
const { CHALLENGE_ENTRY_HOUSE_CUT, getEntryPoolContribution } = await import(
  '~/shared/constants/challenge.constants'
);
const { ChallengeSource } = await import('~/shared/utils/prisma/enums');

const CHALLENGE_ID = 7;
const ENTRY_COLLECTION_ID = 30;
const USER_ID = 42;
const ENTRY_FEE = 100; // pool part = 75 with the 25 house cut

// createBuzzTransactionMany result builder: n new successes, c idempotency conflicts.
const batchResult = (n: number, conflicts: string[] = []) => ({
  transactions: Array.from({ length: n }, (_, i) => `txn-${i}`),
  conflicts,
});

beforeEach(async () => {
  await pg.db.exec(`
    DELETE FROM "ChallengeEntryFee";
    DELETE FROM "Challenge";
    INSERT INTO "Challenge" (id) VALUES (${CHALLENGE_ID});
  `);
  vi.clearAllMocks();
  mockGetMultiAccountTransactionsByPrefix.mockReset();
  mockGetTransactionByExternalId.mockReset();
  mockRefundTransaction.mockReset();
  mockRefundMultiAccountTransaction.mockResolvedValue({ refundedTransactions: [] });
  mockLogToAxiom.mockResolvedValue(undefined);
});

describe('chargeEntryFees — happy paths', () => {
  it('no-op for zero fee: everything is committable, no buzz calls', async () => {
    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [1, 2],
      entryFee: 0,
      fromAccountType: 'yellow',
    });
    expect(result).toEqual({ paidImageIds: [1, 2], unpaidImageIds: [] });
    expect(mockCreateBuzzTransactionMany).not.toHaveBeenCalled();
  });

  it('charges a house leg and a pool leg per image, with the documented id scheme', async () => {
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(2)) // house batch
      .mockResolvedValueOnce(batchResult(2)); // pool batch

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10, 11],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });

    expect(result).toEqual({ paidImageIds: [10, 11], unpaidImageIds: [] });

    const [houseBatch] = mockCreateBuzzTransactionMany.mock.calls[0];
    const [poolBatch] = mockCreateBuzzTransactionMany.mock.calls[1];
    expect(houseBatch.map((t: any) => t.externalTransactionId)).toEqual([
      'challenge-entry-house-7-10',
      'challenge-entry-house-7-11',
    ]);
    expect(houseBatch.every((t: any) => t.amount === CHALLENGE_ENTRY_HOUSE_CUT)).toBe(true);
    expect(poolBatch.map((t: any) => t.externalTransactionId)).toEqual([
      'challenge-entry-fee-7-10',
      'challenge-entry-fee-7-11',
    ]);
    expect(poolBatch.every((t: any) => t.amount === ENTRY_FEE - CHALLENGE_ENTRY_HOUSE_CUT)).toBe(
      true
    );

    expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE) * 2);
  });

  it('retry with everything already paid and credited: all conflicts, paid, and NO pool growth', async () => {
    await pg.db.exec(
      `INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId") VALUES (${CHALLENGE_ID}, 10, ${ENTRY_COLLECTION_ID}, ${USER_ID})`
    );
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(0, ['challenge-entry-house-7-10']))
      .mockResolvedValueOnce(batchResult(0, ['challenge-entry-fee-7-10']));

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });

    expect(result).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(await prizePool()).toBe(0);
  });

  it('fee at or below the house cut: single house-only leg, no pool batch', async () => {
    mockCreateBuzzTransactionMany.mockResolvedValueOnce(batchResult(1));

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10],
      entryFee: CHALLENGE_ENTRY_HOUSE_CUT,
      fromAccountType: 'yellow',
    });

    expect(result).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(mockCreateBuzzTransactionMany).toHaveBeenCalledTimes(1);
    expect(await prizePool()).toBe(0);
  });
});

describe('chargeEntryFees — partial failure (the no-refund contract)', () => {
  it('pool shortfall: paid = ledger-verified subset, NOTHING refunded, house orphans logged', async () => {
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(3)) // house: all 3 settle
      .mockResolvedValueOnce(batchResult(1)); // pool: only 1 of 3 settles (2 dropped: no funds)
    // Ledger truth for the pool legs once the pool batch ran: image 10 charged, 11/12 missing.
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      extId === 'challenge-entry-fee-7-10' && mockCreateBuzzTransactionMany.mock.calls.length >= 2
        ? { amount: 75 }
        : null
    );

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10, 11, 12],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });

    expect(result.paidImageIds).toEqual([10]);
    expect(result.unpaidImageIds).toEqual([11, 12]);

    // THE invariant: no refund of any kind on the partial path (a refunded leg would read as
    // an idempotency conflict on retry and let the entry commit for free).
    expect(mockRefundTransaction).not.toHaveBeenCalled();
    expect(mockRefundMultiAccountTransaction).not.toHaveBeenCalled();

    // Pool still grows by the ONE new pool charge (that image is committable).
    expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE) * 1);

    // House-only orphans surfaced for monitoring.
    expect(mockLogToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'challenge-entry-fee-partial-charge',
        houseOnlyImageIds: [11, 12],
      })
    );
  });

  it('house shortfall: pool is only attempted for house-settled images', async () => {
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(1)) // house: 1 of 3 settles
      .mockResolvedValueOnce(batchResult(1)); // pool: that 1 settles
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      extId === 'challenge-entry-house-7-10' && mockCreateBuzzTransactionMany.mock.calls.length >= 1
        ? { amount: 25 }
        : null
    );

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10, 11, 12],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });

    expect(result.paidImageIds).toEqual([10]);
    expect(result.unpaidImageIds).toEqual([11, 12]);

    const [poolBatch] = mockCreateBuzzTransactionMany.mock.calls[1];
    expect(poolBatch.map((t: any) => t.externalTransactionId)).toEqual([
      'challenge-entry-fee-7-10',
    ]);
    expect(mockRefundTransaction).not.toHaveBeenCalled();
  });

  it('half-paid image self-heals on retry: house conflicts, pool charges fresh', async () => {
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(0, ['challenge-entry-house-7-10'])) // prior house leg
      .mockResolvedValueOnce(batchResult(1)); // pool leg charged now

    const result = await chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });

    expect(result).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE) * 1);
  });
});

/**
 * How the batch endpoint reports a leg whose externalTransactionId is already on the ledger (no
 * money moves either way):
 * - 'existing-id': listed in `transactions` with the EXISTING transaction id (today).
 * - 'conflict': listed in `conflicts` (once Buzz stops pre-checking duplicates).
 */
describe.each(['existing-id', 'conflict'] as const)(
  'chargeEntryFees — re-validating images already charged (duplicate as %s)',
  (shape) => {
    let ledger: Map<string, string>;

    beforeEach(() => {
      ledger = new Map();
      mockCreateBuzzTransactionMany.mockReset();
      mockCreateBuzzTransactionMany.mockImplementation(
        async (txns: Array<{ externalTransactionId: string }>) => {
          const transactions: string[] = [];
          const conflicts: string[] = [];
          for (const t of txns) {
            const existing = ledger.get(t.externalTransactionId);
            if (existing && shape === 'conflict') conflicts.push(t.externalTransactionId);
            else if (existing) transactions.push(existing);
            else {
              const id = `txn-${ledger.size}`;
              ledger.set(t.externalTransactionId, id);
              transactions.push(id);
            }
          }
          return { transactions, conflicts };
        }
      );
      mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
        ledger.has(extId) ? { externalTransactionId: extId } : null
      );
    });

    // The stateful fake must not leak into the suites below, which queue their own results.
    afterEach(() => {
      mockCreateBuzzTransactionMany.mockReset();
    });

    const entryFeesBuzz = async () => {
      const client = (await import('prom-client')).default;
      const metric = client.register
        .getMetricsAsArray()
        .find((m) => m.name.endsWith('challenge_entry_fees_buzz_total')) as unknown as
        | { get: () => Promise<{ values: Array<{ value: number }> }> }
        | undefined;
      const data = await metric?.get();
      return data?.values.reduce((sum, v) => sum + v.value, 0) ?? 0;
    };

    const charge = (imageIds: number[]) =>
      chargeEntryFees({
        challengeId: CHALLENGE_ID,
        collectionId: ENTRY_COLLECTION_ID,
        userId: USER_ID,
        imageIds,
        entryFee: ENTRY_FEE,
        fromAccountType: 'yellow',
      });

    it('grows the pool and counts the fee once, not on every re-validation', async () => {
      await charge([10]);
      const poolBefore = await prizePool();
      const before = await entryFeesBuzz();

      const result = await charge([10]);

      expect(result).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
      expect(await prizePool()).toBe(poolBefore);
      expect(await entryFeesBuzz()).toBe(before);
      expect(ledger.size).toBe(2);
    });

    it('grows the pool only for the images charged for the first time', async () => {
      await charge([10]);
      const poolBefore = await prizePool();
      const before = await entryFeesBuzz();

      const result = await charge([10, 11]);

      expect(result).toEqual({ paidImageIds: [10, 11], unpaidImageIds: [] });
      expect(await prizePool()).toBe(poolBefore + getEntryPoolContribution(ENTRY_FEE));
      expect(await entryFeesBuzz()).toBe(before + ENTRY_FEE);
    });

    it('completes a half-paid image without counting its house leg again', async () => {
      ledger.set('challenge-entry-house-7-10', 'txn-prior');
      const before = await entryFeesBuzz();

      const result = await charge([10]);

      expect(result).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
      expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE));
      expect(await entryFeesBuzz()).toBe(before + ENTRY_FEE - CHALLENGE_ENTRY_HOUSE_CUT);
    });
  }
);

// A pod running the code from before ChallengeEntryFee credits the pool itself when it charges a
// pool leg, so the first record of that leg must not credit it again.
describe('chargeEntryFees — pool legs charged before this code', () => {
  const leg = (extId: string, details: Record<string, unknown>) => ({
    externalTransactionId: extId,
    details,
  });
  const charge = () =>
    chargeEntryFees({
      challengeId: CHALLENGE_ID,
      collectionId: ENTRY_COLLECTION_ID,
      userId: USER_ID,
      imageIds: [10],
      entryFee: ENTRY_FEE,
      fromAccountType: 'yellow',
    });
  const recorded = async () =>
    (await pg.db.query(`SELECT "imageId" FROM "ChallengeEntryFee"`)).rows.length;

  it('records a pool leg with no marker without crediting the pool', async () => {
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      leg(extId, { challengeId: CHALLENGE_ID, imageId: 10 })
    );

    expect(await charge()).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(await recorded()).toBe(1);
    expect(await prizePool()).toBe(0);
    expect(mockCreateBuzzTransactionMany).not.toHaveBeenCalled();
  });

  it('credits a marked pool leg left by a charge that threw before recording it', async () => {
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      leg(extId, { challengeId: CHALLENGE_ID, imageId: 10, recordsPaid: true })
    );

    await charge();
    await charge();

    expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE));
  });

  it('marks the pool legs it charges', async () => {
    mockCreateBuzzTransactionMany
      .mockResolvedValueOnce(batchResult(1))
      .mockResolvedValueOnce(batchResult(1));

    await charge();

    expect(mockCreateBuzzTransactionMany.mock.calls[1][0][0].details).toMatchObject({
      recordsPaid: true,
    });
  });

  it('does not credit a leg the batch reported as a conflict unless the ledger shows the marker', async () => {
    // Another pod charged the pool leg between this call's ledger read and its batch.
    let poolCharged = false;
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      extId.startsWith('challenge-entry-house-') || poolCharged
        ? leg(extId, { challengeId: CHALLENGE_ID, imageId: 10 })
        : null
    );
    mockCreateBuzzTransactionMany.mockImplementationOnce(async () => {
      poolCharged = true;
      return batchResult(0, ['challenge-entry-fee-7-10']);
    });

    expect(await charge()).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(await prizePool()).toBe(0);
  });

  it('credits a leg the batch reported as a conflict when the ledger shows the marker', async () => {
    // The other pod marked its pool leg and crashed before recording it, so the credit is owed.
    let poolCharged = false;
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      extId.startsWith('challenge-entry-house-')
        ? leg(extId, { challengeId: CHALLENGE_ID, imageId: 10 })
        : poolCharged
        ? leg(extId, { challengeId: CHALLENGE_ID, imageId: 10, recordsPaid: true })
        : null
    );
    mockCreateBuzzTransactionMany.mockImplementationOnce(async () => {
      poolCharged = true;
      return batchResult(0, ['challenge-entry-fee-7-10']);
    });

    expect(await charge()).toEqual({ paidImageIds: [10], unpaidImageIds: [] });
    expect(await prizePool()).toBe(getEntryPoolContribution(ENTRY_FEE));
  });
});

describe('chargeInitialPrize account colour', () => {
  it.each(['green', 'yellow'] as const)(
    'debits the creator and credits account 0 in %s',
    async (colour) => {
      mockCreateBuzzTransaction.mockResolvedValueOnce({});

      await chargeInitialPrize({
        challengeId: 3,
        userId: 1,
        amount: 1000,
        fromAccountType: colour,
      });

      expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          toAccountId: 0,
          fromAccountType: colour,
          toAccountType: colour,
          amount: 1000,
        })
      );
    }
  );
});

describe('chargeInitialPrize externalTransactionId', () => {
  beforeEach(() => {
    mockCreateBuzzTransaction.mockReset();
    mockCreateBuzzTransaction.mockResolvedValue({ transactionId: 'tx-1' });
  });

  it('scopes the externalTransactionId by currency (green)', async () => {
    await chargeInitialPrize({ challengeId: 42, userId: 7, amount: 100, fromAccountType: 'green' });
    const [arg] = mockCreateBuzzTransaction.mock.calls[0];
    expect(arg.externalTransactionId).toBe('challenge-initial-prize-42-creator-green');
  });

  it('scopes the externalTransactionId by currency (yellow)', async () => {
    await chargeInitialPrize({
      challengeId: 42,
      userId: 7,
      amount: 100,
      fromAccountType: 'yellow',
    });
    const [arg] = mockCreateBuzzTransaction.mock.calls[0];
    expect(arg.externalTransactionId).toBe('challenge-initial-prize-42-creator-yellow');
  });
});

describe('chargeEntryFees account colour', () => {
  it.each(['green', 'yellow'] as const)(
    'debits the payer and credits account 0 in %s on both house and pool legs',
    async (colour) => {
      mockCreateBuzzTransactionMany
        .mockResolvedValueOnce(batchResult(1)) // house batch
        .mockResolvedValueOnce(batchResult(1)); // pool batch

      await chargeEntryFees({
        challengeId: CHALLENGE_ID,
        collectionId: ENTRY_COLLECTION_ID,
        userId: 1,
        imageIds: [10],
        entryFee: 100,
        fromAccountType: colour,
      });

      expect(mockCreateBuzzTransactionMany).toHaveBeenCalledTimes(2);
      for (const call of mockCreateBuzzTransactionMany.mock.calls) {
        expect(call[0][0]).toEqual(
          expect.objectContaining({
            toAccountId: 0,
            fromAccountType: colour,
            toAccountType: colour,
          })
        );
      }
    }
  );
});

describe('buildWinnerPrizes', () => {
  // The winner picks the currency when claiming, whatever the pool was funded in, so the prize
  // carries none. The key is the one winner payouts have always settled under.
  it('awards each winner a plain Buzz prize under the place-keyed ledger id', () => {
    const prizes = buildWinnerPrizes({
      challengeId: 7,
      title: 'Neon Cats',
      winners: [{ userId: 11, imageId: 99, position: 1, prize: 5000 }],
    });
    expect(prizes).toEqual([
      {
        userId: 11,
        sourceType: 'Challenge',
        sourceId: 7,
        subjectId: 99,
        position: 1,
        amount: 5000,
        title: 'Challenge Winner Prize #1: Neon Cats',
        externalTransactionId: 'challenge-winner-prize-7-11-place-1',
      },
    ]);
  });

  // The choke point's own dedupe is a no-op while both callers dedupe first, so nothing else in the
  // suite reaches it. Without these two it could be deleted with every test still green — and it
  // guards a batch of duplicate transaction ids being handed to an external ledger whose
  // within-batch behaviour we cannot observe.
  it('never emits the same transaction id twice, even if a caller passes a duplicated creator', () => {
    const txs = buildWinnerPrizes({
      challengeId: 7,
      title: 'Neon Cats',
      // One creator named at two places — the shape an un-deduped caller would produce.
      winners: [
        { userId: 11, position: 1, prize: 5000 },
        { userId: 11, position: 2, prize: 2500 },
        { userId: 22, position: 3, prize: 1000 },
      ],
    });

    const ids = txs.map((tx) => tx.externalTransactionId);
    expect(new Set(ids).size).toBe(ids.length);
    // The better place survives: dropping the first would silently under-pay.
    expect(ids).toEqual([
      'challenge-winner-prize-7-11-place-1',
      'challenge-winner-prize-7-22-place-3',
    ]);
  });

  // `origin: chokepoint` rather than `source`: normSource folds enum drift AND a caller's own null
  // source into `unknown`, so source alone cannot identify a choke-point drop.
  const readChokepointDrops = async () => {
    const client = (await import('prom-client')).default;
    const metric = client.register.getSingleMetric(
      'civitai_app_challenge_winner_duplicate_pick_total'
    ) as unknown as {
      get: () => Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }>;
    } | null;
    if (!metric) return undefined;
    const data = await metric.get();
    return data.values.find((v) => v.labels.origin === 'chokepoint')?.value;
  };

  it('records the drop, so money vanishing here can never be silent', async () => {
    const before = (await readChokepointDrops()) ?? 0;

    buildWinnerPrizes({
      challengeId: 7,
      title: 'Neon Cats',
      winners: [
        { userId: 11, position: 1, prize: 5000 },
        { userId: 11, position: 2, prize: 2500 },
      ],
    });

    expect(await readChokepointDrops()).toBe(before + 1);
  });

  // The counter is documented as sitting flat at zero and is an alert trigger, so proving it fires
  // is only half the contract — a version that increments on every payout would pass the test above
  // and page continuously.
  it('stays silent on a clean pick — the counter cannot drift up on normal payouts', async () => {
    const before = (await readChokepointDrops()) ?? 0;

    buildWinnerPrizes({
      challengeId: 7,
      title: 'Neon Cats',
      winners: [
        { userId: 11, position: 1, prize: 5000 },
        { userId: 22, position: 2, prize: 2500 },
        { userId: 33, position: 3, prize: 1000 },
      ],
    });

    expect((await readChokepointDrops()) ?? 0).toBe(before);
  });

  // Records PLACEMENTS dropped, not "a duplicate happened". With a single-duplicate fixture only,
  // a hardcoded 1 would pass — and this counter is the sole record of how much money vanished.
  it('records how many placements were dropped, not merely that some were', async () => {
    const before = (await readChokepointDrops()) ?? 0;

    buildWinnerPrizes({
      challengeId: 7,
      title: 'Neon Cats',
      winners: [
        { userId: 11, position: 1, prize: 5000 },
        { userId: 11, position: 2, prize: 2500 },
        { userId: 11, position: 3, prize: 1000 },
      ],
    });

    expect(await readChokepointDrops()).toBe(before + 2);
  });
});

describe('refundUserChallengeFunds — void refunds pool legs only', () => {
  it('refunds the pool prefix and the initial prize prefix, never the house prefix', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 500,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });

    await refundUserChallengeFunds(CHALLENGE_ID);

    const prefixes = mockRefundMultiAccountTransaction.mock.calls.map(
      ([input]) => input.externalTransactionIdPrefix
    );
    expect(prefixes).toEqual(['challenge-entry-fee-7-', 'challenge-initial-prize-7-creator']);
    expect(prefixes.some((p: string) => p.includes('house'))).toBe(false);
  });

  it('no-op for non-User challenges', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.System,
      basePrizePool: 500,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });

    const result = await refundUserChallengeFunds(CHALLENGE_ID);
    expect(result).toEqual({ refundedEntries: 0 });
    expect(mockRefundMultiAccountTransaction).not.toHaveBeenCalled();
  });

  // The buzz service returns 404 (→ TRPCError NOT_FOUND) when a prefix matches no transactions —
  // e.g. an entryFee challenge cancelled with zero paid entries. Nothing to reverse must be a
  // no-op, not an error that aborts the surrounding void/delete.
  it('tolerates the buzz NOT_FOUND when a prefix matches no transactions', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 500,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });
    mockRefundMultiAccountTransaction.mockRejectedValue(
      new TRPCError({ code: 'NOT_FOUND', message: 'Not found' })
    );

    await expect(refundUserChallengeFunds(CHALLENGE_ID)).resolves.toEqual({ refundedEntries: 0 });
  });

  const conflict = () =>
    new TRPCError({
      code: 'BAD_REQUEST',
      message: 'There is a conflict with the transaction',
      cause: new BuzzApiError(409, 'Conflict'),
    });
  const poolLeg = (imageId: number) => ({
    transactionId: `tx-${imageId}`,
    externalTransactionId: `challenge-entry-fee-7-${imageId}`,
    amount: 75,
  });

  // A challenge voided first and deleted afterwards hits the 409 on the delete; treating it as a
  // failure aborted the delete and left the challenge undeletable forever.
  it('tolerates the buzz conflict when every leg was already refunded', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 0,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });
    mockRefundMultiAccountTransaction.mockRejectedValue(conflict());
    mockGetMultiAccountTransactionsByPrefix.mockResolvedValue([poolLeg(10), poolLeg(11)]);
    mockGetTransactionByExternalId.mockResolvedValue({ amount: 75 });

    await expect(refundUserChallengeFunds(CHALLENGE_ID)).resolves.toEqual({ refundedEntries: 0 });
    expect(mockRefundTransaction).not.toHaveBeenCalled();
  });

  // The prefix refund answers 409 when ANY leg has a refund, and then reverses none of the others:
  // an entry charged after an earlier void would otherwise never be returned.
  it('refunds the entries a conflict left unrefunded', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 0,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });
    mockRefundMultiAccountTransaction.mockRejectedValue(conflict());
    mockGetMultiAccountTransactionsByPrefix.mockResolvedValue([
      poolLeg(10),
      poolLeg(11),
      poolLeg(12),
    ]);
    mockGetTransactionByExternalId.mockImplementation(async (extId: string) =>
      extId === 'refund-tx-11' ? { amount: 75 } : null
    );
    mockRefundTransaction.mockResolvedValue({ transactionId: 'ok' });

    await expect(refundUserChallengeFunds(CHALLENGE_ID)).resolves.toEqual({ refundedEntries: 2 });
    expect(mockGetMultiAccountTransactionsByPrefix).toHaveBeenCalledWith('challenge-entry-fee-7-');
    expect(mockRefundTransaction.mock.calls.map(([id]) => id)).toEqual(['tx-10', 'tx-12']);
  });

  // Tolerance is keyed to the buzz status, not to BAD_REQUEST — a bad request from anywhere else
  // is still a real failure.
  it('rethrows a BAD_REQUEST that did not come from the buzz service', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 0,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });
    mockRefundMultiAccountTransaction.mockRejectedValue(
      new TRPCError({ code: 'BAD_REQUEST', message: 'There is a conflict with the transaction' })
    );

    await expect(refundUserChallengeFunds(CHALLENGE_ID)).rejects.toThrow(
      'There is a conflict with the transaction'
    );
  });

  // A non-404 buzz failure is a real error and must still propagate.
  it('rethrows non-NOT_FOUND buzz errors', async () => {
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      basePrizePool: 0,
      createdById: USER_ID,
      entryFee: ENTRY_FEE,
    });
    mockRefundMultiAccountTransaction.mockRejectedValue(
      new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'boom' })
    );

    await expect(refundUserChallengeFunds(CHALLENGE_ID)).rejects.toThrow('boom');
  });
});

// The pool only grows through paid entry legs, so an entry that lands in the collection without
// one (a fee-exempt submission, a rolled-back charge that left the row behind) silently shrinks
// every winner's payout. Completion must flag that gap rather than pay out quietly.
describe('reportPoolFundingShortfall', () => {
  const COLLECTION_ID = 3030;

  const wireChallenge = (overrides: Record<string, unknown> = {}) =>
    mockChallengeFindUnique.mockResolvedValue({
      source: ChallengeSource.User,
      entryFee: ENTRY_FEE,
      basePrizePool: 0,
      prizePool: 0,
      ...overrides,
    });

  it('warns when the collected pool is below what the accepted entries imply', async () => {
    wireChallenge();
    mockCollectionItemCount.mockResolvedValue(2);

    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: COLLECTION_ID });

    const expectedPool = getEntryPoolContribution(ENTRY_FEE) * 2;
    expect(mockLogToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'warning',
        name: 'challenge-pool-funding-shortfall',
        challengeId: CHALLENGE_ID,
        entryCount: 2,
        prizePool: 0,
        expectedPool,
        shortfall: expectedPool,
      })
    );
  });

  it('counts the escrowed initial prize as funding, not as a shortfall', async () => {
    wireChallenge({ basePrizePool: 500, prizePool: 500 + getEntryPoolContribution(ENTRY_FEE) });
    mockCollectionItemCount.mockResolvedValue(1);

    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: COLLECTION_ID });

    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });

  // Removed/rejected entries keep their (never-refunded) fee in the pool, so a pool above the
  // accepted-entry total is expected — not a shortfall.
  it('stays quiet when the pool exceeds the accepted-entry total', async () => {
    wireChallenge({ prizePool: getEntryPoolContribution(ENTRY_FEE) * 5 });
    mockCollectionItemCount.mockResolvedValue(1);

    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: COLLECTION_ID });

    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });

  it('ignores challenges that charge no entry fee, and non-user challenges', async () => {
    mockCollectionItemCount.mockResolvedValue(3);

    wireChallenge({ entryFee: 0 });
    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: COLLECTION_ID });

    wireChallenge({ source: ChallengeSource.System });
    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: COLLECTION_ID });

    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });

  it('no-ops for a challenge without a collection', async () => {
    await reportPoolFundingShortfall({ challengeId: CHALLENGE_ID, collectionId: null });

    expect(mockChallengeFindUnique).not.toHaveBeenCalled();
    expect(mockLogToAxiom).not.toHaveBeenCalled();
  });
});
