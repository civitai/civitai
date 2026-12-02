import { BuzzApiError } from '@civitai/buzz';
import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { describe, it, expect, vi, beforeEach, afterAll, afterEach, beforeAll } from 'vitest';
import { REDIS_KEYS } from '~/server/redis/client';
import { createLuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import { CacheTTL } from '~/server/common/constants';
import { OnboardingSteps } from '~/server/common/enums';
import { BANKABLE_CUTOVER, MIN_CREATOR_SCORE } from '~/shared/constants/creator-program.constants';
import { TransactionType, buzzBankTypes } from '~/shared/constants/buzz.constants';
import { CashWithdrawalStatus } from '~/shared/utils/prisma/enums';
import type * as FliptClient from '~/server/flipt/client';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  PEAK_EARNING_PREDICATE_SQL,
  PRE_CUTOVER_PEAK_EARNING_PREDICATE_SQL,
  RECEIVED_FROM_USER_SQL,
  SENT_TO_USER_SQL,
} from '~/server/services/creator-program-bankable';

// ── Hoisted mocks ──────────────────────────────────────────────────────────────
const {
  mockClickhouse,
  mockCreateBuzzTransaction,
  mockGetCounterPartyBuzzTransactions,
  mockGetUserBuzzAccount,
  mockGetTopContributors,
  mockRefundTransaction,
  mockCreateNotification,
  mockPayToTipaltiAccount,
  mockSignalClient,
  mockFetchThroughCache,
  mockBustFetchThroughCache,
  mockClearCacheByPattern,
  mockCachedObject,
  mockCreateCachedObject,
  mockGetHighestTierSubscription,
  capturedCacheConfigs,
} = vi.hoisted(() => {
  const mockCachedObject = {
    fetch: vi.fn().mockResolvedValue({}),
    bust: vi.fn().mockResolvedValue(undefined),
    flush: vi.fn().mockResolvedValue(undefined),
  };

  // Plain array rather than reading mockCreateCachedObject.mock.calls: the caches are created
  // lazily once per module, so whichever test triggers creation may run before a beforeEach
  // clearAllMocks wipes the record of it.
  const capturedCacheConfigs: any[] = [];

  return {
    capturedCacheConfigs,
    mockClickhouse: {
      $query: vi.fn().mockResolvedValue([]),
    },
    mockCreateBuzzTransaction: vi.fn().mockResolvedValue({ transactionId: 'tx-123' }),
    mockGetCounterPartyBuzzTransactions: vi.fn().mockResolvedValue({
      counterPartyAccountType: 'yellow',
      totalBalance: 0,
    }),
    mockGetUserBuzzAccount: vi.fn().mockResolvedValue([{ balance: 0 }]),
    mockGetTopContributors: vi.fn().mockResolvedValue({}),
    mockRefundTransaction: vi.fn().mockResolvedValue(undefined),
    mockCreateNotification: vi.fn().mockResolvedValue(undefined),
    mockPayToTipaltiAccount: vi.fn().mockResolvedValue({
      paymentBatchId: 'batch-1',
      paymentRefCode: 'ref-1',
    }),
    mockSignalClient: { topicSend: vi.fn() },
    mockFetchThroughCache: vi.fn(async (_key: string, fn: () => Promise<any>) => fn()),
    mockBustFetchThroughCache: vi.fn().mockResolvedValue(undefined),
    mockClearCacheByPattern: vi.fn().mockResolvedValue(undefined),
    mockCachedObject,
    mockCreateCachedObject: vi.fn((config: any) => {
      capturedCacheConfigs.push(config);
      return mockCachedObject;
    }),
    mockGetHighestTierSubscription: vi.fn().mockResolvedValue(null),
  };
});

const { mockGetTransactionByExternalId } = vi.hoisted(() => ({
  mockGetTransactionByExternalId: vi.fn(),
}));

vi.mock('~/server/clickhouse/client', () => ({ clickhouse: mockClickhouse }));
const fliptFlags = vi.hoisted(() => ({ boughtBankable: false }));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFliptSync: (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.CREATOR_PROGRAM_BOUGHT_BUZZ_BANKABLE
        ? fliptFlags.boughtBankable
        : null,
  };
});
vi.mock('~/server/services/buzz.service', () => ({
  getTransactionByExternalId: mockGetTransactionByExternalId,
  createBuzzTransaction: mockCreateBuzzTransaction,
  createMultiAccountBuzzTransaction: vi.fn(),
  getCounterPartyBuzzTransactions: mockGetCounterPartyBuzzTransactions,
  getUserBuzzAccount: mockGetUserBuzzAccount,
  getTopContributors: mockGetTopContributors,
  refundTransaction: mockRefundTransaction,
  getAccountsBalances: vi.fn().mockResolvedValue([]),
}));
vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));
vi.mock('~/server/services/user-payment-configuration.service', () => ({
  payToTipaltiAccount: mockPayToTipaltiAccount,
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  fetchThroughCache: mockFetchThroughCache,
  bustFetchThroughCache: mockBustFetchThroughCache,
  clearCacheByPattern: mockClearCacheByPattern,
  createCachedObject: mockCreateCachedObject,
}));
vi.mock('~/server/services/subscriptions.service', () => ({
  getHighestTierSubscription: mockGetHighestTierSubscription,
}));
vi.mock('~/utils/signal-client', () => ({ signalClient: mockSignalClient }));
vi.mock('~/server/prom/client', () => ({ userUpdateCounter: { inc: vi.fn() } }));
vi.mock('~/utils/errorHandling', () => ({
  withRetries: vi.fn(async (fn: () => Promise<any>) => fn()),
}));
// NOTE: a DIFFERENT module from `~/utils/errorHandling` above — this is the server-side one that
// owns `handleLogError` / `throwBadRequestError`. Spread the original so the throw helpers stay real.
const { mockHandleLogError } = vi.hoisted(() => ({ mockHandleLogError: vi.fn() }));
vi.mock('~/server/utils/errorHandling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('~/server/utils/errorHandling')>()),
  handleLogError: mockHandleLogError,
}));

// ── Import the service under test ──────────────────────────────────────────────
import {
  bankBuzz,
  ensureWithdrawalRefCode,
  extractBuzz,
  getBankCap,
  getBanked,
  getCompensationPool,
  getCreatorRequirements,
  getPoolParticipantsV2,
  getUserCapCache,
  joinCreatorsProgram,
  updateCashWithdrawal,
  withdrawCash,
} from '~/server/services/creator-program.service';
import { getCurrentValue, getForecastedValue } from '~/server/utils/creator-program.utils';
import { creatorScoreCategorySumSql } from '~/shared/utils/creator-score';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import {
  decidePayoutReview,
  openPayoutHold,
} from '~/server/services/creator-program-prepayout-review/hold';
import { installPayoutReviewTable } from '~/server/services/creator-program-prepayout-review/__tests__/payout-review-fake';
import { redisMock } from '~/__tests__/mocks/redis.mock';
// Globally stubbed in `src/__tests__/setup.ts` — imported here only to drive its rejection.
import { refreshSession } from '~/server/auth/session-invalidation';
const mockDbWrite = dbMock.dbWrite;
const mockSysRedis = redisMock.sysRedis;

// ── Helpers ────────────────────────────────────────────────────────────────────
const userId = 42;
const defaultCap = {
  id: userId,
  definition: { tier: 'silver' as const, limit: 1000000, percentOfPeakEarning: 1.25 },
  peakEarning: { month: new Date(), earned: 500000 },
  cap: 625000,
  countsCompensation: false,
};

function mockUser(overrides: Record<string, any> = {}) {
  return { id: userId, onboarding: 0, ...overrides };
}

/** Set up the cap cache mock to return a valid cap for the user */
function mockCapCache() {
  mockCachedObject.fetch.mockResolvedValue({ [userId]: defaultCap });
}

/** Mock getBankedBalance counterparty responses for green then yellow (buzzBankTypes order) */
function mockBankedAmounts(green: number, yellow: number) {
  mockGetCounterPartyBuzzTransactions
    .mockResolvedValueOnce({ counterPartyAccountType: 'green', totalBalance: green })
    .mockResolvedValueOnce({ counterPartyAccountType: 'yellow', totalBalance: yellow });
}

// ── Tests ──────────────────────────────────────────────────────────────────────
// Pin time to mid-month so both banking (1st-27th) and (flipped) extraction
// (1st-27th) phases are open during tests. The default getPhases logic puts
// extraction in the last 3 days of the month; running tests near month-end
// flips banking closed and breaks every bank/extract test otherwise.
beforeAll(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
});
afterAll(() => {
  vi.useRealTimers();
});

beforeEach(() => {
  vi.clearAllMocks();
  // clearAllMocks keeps queued once-values, so a test that leaves some unread breaks the next one.
  mockGetCounterPartyBuzzTransactions
    .mockReset()
    .mockResolvedValue({ counterPartyAccountType: 'yellow', totalBalance: 0 });
  mockCachedObject.fetch.mockReset().mockResolvedValue({});
  mockSysRedis.get.mockResolvedValue(null);
  // Default fetchThroughCache: just call the function
  mockFetchThroughCache.mockImplementation(async (_key: string, fn: () => Promise<any>) => fn());
});

// ─── user cap cache (peak earning) ─────────────────────────────────────────────
describe('userCapCache peak-earning query', () => {
  /** Run the cap cache's lookupFn and return the ClickHouse SQL it issued. */
  async function runLookup(ids: number[], peakRows: any[] = []) {
    getUserCapCache();
    const config = capturedCacheConfigs.find((c) => c.key === REDIS_KEYS.CREATOR_PROGRAM.CAPS);
    if (!config) throw new Error('cap cache was never created');

    mockClickhouse.$query.mockResolvedValueOnce(peakRows);
    const result = await config.lookupFn(ids);

    const call = mockClickhouse.$query.mock.calls.at(-1);
    if (!call) throw new Error('peak-earning query was never issued');
    const [parts, ...values] = call as [string[], ...any[]];
    const sql = parts.reduce((acc, part, i) => acc + part + (values[i] ?? ''), '');

    return { sql, result };
  }

  beforeEach(() => {
    mockDbWrite.$queryRawUnsafe.mockResolvedValue([{ userId, tier: 'gold' }]);
  });

  it('excludes system-minted tips, which are manual support credits and not earnings', async () => {
    const { sql } = await runLookup([userId]);

    expect(sql).not.toMatch(/'tip'/);
  });

  it('counts user-paid tips and generation tips from the cutover', async () => {
    vi.setSystemTime(BANKABLE_CUTOVER);
    try {
      const { sql } = await runLookup([userId]);

      expect(sql).toMatch(/type = 'tip' AND fromAccountId != 0 AND fromAccountId != toAccountId/);
      expect(sql).toMatch(/startsWith\(externalTransactionId, 'generation-tip-'\)/);
    } finally {
      vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
    }
  });

  it('counts license fees and early-access purchases', async () => {
    const { sql } = await runLookup([userId]);

    expect(sql).toMatch(/'licenseFee'/);
    expect(sql).toMatch(/type = 'purchase' AND fromAccountId != 0/);
  });

  it('still counts generation compensation before the bankable-amount cutover', async () => {
    const { sql, result } = await runLookup([userId]);

    expect(sql).toContain(`WHERE ${PRE_CUTOVER_PEAK_EARNING_PREDICATE_SQL}\n`);
    expect(result[userId].countsCompensation).toBe(true);
  });

  it('stops counting generation compensation from the cutover', async () => {
    vi.setSystemTime(BANKABLE_CUTOVER);
    try {
      const { sql, result } = await runLookup([userId]);

      expect(sql).toContain(`WHERE ${PEAK_EARNING_PREDICATE_SQL}\n`);
      // Only generation tips, never the generation price itself.
      expect(sql).not.toMatch(
        /'compensation'(?! AND fromAccountId = 0 AND startsWith\(externalTransactionId, 'generation-tip-'\))/
      );
      expect(result[userId].countsCompensation).toBe(false);
    } finally {
      vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
    }
  });

  // This clause decides which Buzz counts toward Peak Earning Month, and so toward a creator's Cap,
  // and a wrong one returns a plausible number rather than an error. Column and list are asserted
  // together, anchored to the line: asserting the list alone left `toAccountType` free, and
  // narrowing it to `fromAccountType` passed every test in this block. The anchor is what makes
  // commenting the clause out fail, since the text would otherwise still be present in the query.
  it('narrows the peak-earning sum to the bankable types arriving in the account', async () => {
    const { sql } = await runLookup([userId]);

    const bankable = buzzBankTypes.map((type) => `'${type}'`).join(', ');
    // String.raw, not a plain template: `\s` in one is the letter s, which cannot consume the
    // query's indentation, so the pattern matches nothing and this test fails outright.
    expect(sql).toMatch(new RegExp(String.raw`\n\s*AND toAccountType IN \(${bankable}\)`));
  });

  // Pinned whole: a wrong join key or window still returns a plausible peak. The sent leg has no
  // upper date bound, so Buzz sent back this month still nets an earlier month.
  it('nets out of each month what the creator sent the users who paid them', async () => {
    vi.setSystemTime(BANKABLE_CUTOVER);
    try {
      const { sql } = await runLookup([userId]);

      const bankable = buzzBankTypes.map((type) => `'${type}'`).join(', ');
      const since = `toStartOfMonth(date) >= toStartOfMonth(subtractMonths(now(), 12))`;
      const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
      expect(squash(sql)).toBe(
        squash(`SELECT id, month, gross - returned AS earned
        FROM (
          SELECT toAccountId as id, toStartOfMonth(date) as month, SUM(amount) as gross
          FROM buzzTransactions
          WHERE ${PEAK_EARNING_PREDICATE_SQL}
          AND toAccountType IN (${bankable})
          AND toAccountId IN (${userId})
          AND ${since}
          AND toStartOfMonth(date) < toStartOfMonth(now())
          GROUP BY month, toAccountId
        ) AS earnings
        LEFT JOIN (
          SELECT received.id AS id, received.month AS month, SUM(least(received.amount, sent.amount)) AS returned
          FROM (
            SELECT toAccountId AS id, toStartOfMonth(date) AS month, fromAccountId AS counterparty, SUM(amount) AS amount
            FROM buzzTransactions
            WHERE ${PEAK_EARNING_PREDICATE_SQL} AND ${RECEIVED_FROM_USER_SQL}
            AND toAccountType IN (${bankable})
            AND toAccountId IN (${userId})
            AND ${since}
            AND toStartOfMonth(date) < toStartOfMonth(now())
            GROUP BY id, month, counterparty
          ) AS received
          INNER JOIN (
            SELECT fromAccountId AS id, toAccountId AS counterparty, SUM(amount) AS amount
            FROM buzzTransactions
            WHERE ${SENT_TO_USER_SQL}
            AND fromAccountId IN (${userId})
            AND ${since}
            GROUP BY id, counterparty
          ) AS sent ON sent.id = received.id AND sent.counterparty = received.counterparty
          GROUP BY id, month
        ) AS netted USING (id, month)
        ORDER BY earned DESC
        LIMIT 1 BY id;`)
      );
    } finally {
      vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
    }
  });

  it('derives the cap from the peak month returned by ClickHouse', async () => {
    const month = new Date('2026-01-01T00:00:00Z');
    const { result } = await runLookup([userId], [{ id: userId, month, earned: 800000 }]);

    // gold: peak x 1.5, uncapped
    expect(result[userId].cap).toBe(1200000);
    expect(result[userId].peakEarning).toEqual({ id: userId, month, earned: 800000 });
  });
});

// ─── getCreatorRequirements ────────────────────────────────────────────────────
describe('getCreatorRequirements', () => {
  it('returns score and membership', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'silver' },
    ]);

    const result = await getCreatorRequirements(userId);

    expect(result.score.current).toBe(MIN_CREATOR_SCORE + 1000);
    expect(result.membership).toBe('silver');
    expect(result.validMembership).toBe('silver');
  });

  it('returns validMembership=false for free tier', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ score: 5000, membership: 'free' }]);

    const result = await getCreatorRequirements(userId);

    expect(result.membership).toBeUndefined();
    expect(result.validMembership).toBe(false);
  });

  it('returns validMembership=false for founder tier', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ score: 20000, membership: 'founder' }]);

    const result = await getCreatorRequirements(userId);

    expect(result.membership).toBe('founder');
    expect(result.validMembership).toBe(false);
  });

  // The sum's arithmetic runs against Postgres in creator-score-grant.behavior.test.ts; this pins
  // that the statement sent is GREATEST(that sum, the stored total).
  it('scores the larger of every category summed and the stored total', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ score: 1, membership: 'silver' }]);

    await getCreatorRequirements(userId);

    const [strings, ...values] = mockDbWrite.$queryRaw.mock.calls.at(-1) as [
      TemplateStringsArray,
      ...unknown[]
    ];
    const sent = strings
      .reduce((sql, part, i) => {
        const value = values[i - 1] as { sql?: string } | undefined;
        return sql + (typeof value?.sql === 'string' ? value.sql : '?') + part;
      })
      .replace(/--[^\n]*/g, '')
      .replace(/\s+/g, ' ');
    expect(sent).toContain(
      `GREATEST( ${creatorScoreCategorySumSql(
        'u.meta'
      )}, COALESCE((meta->'scores'->'total')::numeric, 0) ) as score`
    );
    expect(sent).toContain(`COALESCE((u.meta->'scores'->>'staffAwarded')::numeric, 0)`);
  });
});

// ─── joinCreatorsProgram ───────────────────────────────────────────────────────
describe('joinCreatorsProgram', () => {
  it('succeeds when requirements are met', async () => {
    // getCreatorRequirements query
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'silver' },
    ]);
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(mockUser());
    mockDbWrite.$executeRaw.mockResolvedValueOnce(undefined);

    await expect(joinCreatorsProgram(userId)).resolves.not.toThrow();
    expect(mockDbWrite.$executeRaw).toHaveBeenCalled();
  });

  it('rejects users without a valid membership', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'free' },
    ]);

    await expect(joinCreatorsProgram(userId)).rejects.toThrow();
  });

  it('rejects users with insufficient creator score', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ score: 100, membership: 'silver' }]);

    await expect(joinCreatorsProgram(userId)).rejects.toThrow();
  });

  it('rejects banned users', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'silver' },
    ]);
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(
      mockUser({ onboarding: OnboardingSteps.BannedCreatorProgram })
    );

    await expect(joinCreatorsProgram(userId)).rejects.toThrow();
  });

  // ── #4304: a failed cache bust must not 500 a committed join ────────────────
  //
  // Same shape as the five sites in the issue's PR, and the same COLUMN as
  // `completeOnboardingHandler`: the `onboarding` bitmask is written by the raw UPDATE above, then
  // the session cache is busted. Reachable from tRPC `creatorProgram.joinCreatorsProgram`
  // (protectedProcedure) and `pages/api/v1/creator-program/join.ts`, so an unreachable cache redis
  // used to hand the user a 500 for a membership they had already joined — and the client's retry
  // re-runs a requirements check that now passes against a row that already has the flag set.
  const armJoin = () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'silver' },
    ]);
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(mockUser());
    mockDbWrite.$executeRaw.mockResolvedValueOnce(undefined);
  };

  it('positive control — the bust is actually reached on the happy path', async () => {
    armJoin();

    await joinCreatorsProgram(userId);

    expect(vi.mocked(refreshSession)).toHaveBeenCalledWith(userId, { caller: 'membership' });
  });

  it('still resolves when the session bust fails, after the join is committed', async () => {
    armJoin();
    vi.mocked(refreshSession).mockRejectedValueOnce(new Error('cache redis unreachable'));

    await expect(joinCreatorsProgram(userId)).resolves.not.toThrow();
    // The bitmask really was written — that is what makes a 500 here a lie rather than a warning.
    expect(mockDbWrite.$executeRaw).toHaveBeenCalled();
  });

  it('STILL fails when the join write itself fails — the guard is narrow', async () => {
    mockDbWrite.$queryRaw.mockResolvedValueOnce([
      { score: MIN_CREATOR_SCORE + 1000, membership: 'silver' },
    ]);
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(mockUser());
    mockDbWrite.$executeRaw.mockRejectedValueOnce(new Error('db write failed'));

    await expect(joinCreatorsProgram(userId)).rejects.toThrow('db write failed');
  });
});

// ─── getBanked ─────────────────────────────────────────────────────────────────
describe('getBanked', () => {
  it('returns per-type banked amounts and combined total', async () => {
    mockCapCache();
    mockBankedAmounts(30000, 50000);

    const result = await getBanked(userId);

    expect(result.perType.green).toBe(30000);
    expect(result.perType.yellow).toBe(50000);
    expect(result.total).toBe(80000);
    // Both types queried against the same creatorProgramBank account
    expect(mockGetCounterPartyBuzzTransactions).toHaveBeenCalledTimes(2);
    const calls = mockGetCounterPartyBuzzTransactions.mock.calls;
    expect(calls[0][0].accountType).toBe('creatorProgramBank');
    expect(calls[1][0].accountType).toBe('creatorProgramBank');
  });

  it('returns unified cap from highest membership tier', async () => {
    mockCapCache();
    mockBankedAmounts(0, 0);

    const result = await getBanked(userId);

    expect(result.cap).toBeDefined();
    expect(result.cap.cap).toBe(defaultCap.cap);
  });
});

// ─── bankBuzz ──────────────────────────────────────────────────────────────────
describe('bankBuzz', () => {
  beforeEach(() => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.customerSubscription.findFirst.mockResolvedValue({
      product: { metadata: { tier: 'silver' } },
    });
    mockCapCache();
    mockBankedAmounts(0, 0);

    // getCompensationPool mocks (called after banking for signal)
    mockClickhouse.$query.mockResolvedValue([{ balance: 35000 }]);
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 100000 }]);
  });

  it('banks yellow buzz into creatorProgramBank', async () => {
    await bankBuzz(userId, 10000, 'yellow');

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        amount: 10000,
        fromAccountId: userId,
        fromAccountType: 'yellow',
        toAccountType: 'creatorProgramBank',
        type: TransactionType.Bank,
      })
    );
  });

  it('banks green buzz into creatorProgramBank (same unified account)', async () => {
    await bankBuzz(userId, 10000, 'green');

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        fromAccountType: 'green',
        toAccountType: 'creatorProgramBank',
        type: TransactionType.Bank,
      })
    );
  });

  it('rejects blue buzz', async () => {
    await expect(bankBuzz(userId, 10000, 'blue')).rejects.toThrow();
  });

  describe('after the bankable-amount cutover', () => {
    beforeEach(() => {
      vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    });
    afterEach(() => {
      vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
    });

    function mockBankableLedger({
      snapshot,
      earned,
      bought = 0,
    }: {
      snapshot: number;
      earned: number;
      bought?: number;
    }) {
      mockClickhouse.$query.mockImplementation(async (parts: string[] | string) => {
        const sql = typeof parts === 'string' ? parts : parts.join('');
        if (sql.includes('AS balance')) return [{ balance: String(snapshot) }];
        if (sql.includes('AS consumed'))
          return [{ earned: String(earned), bought: String(bought), consumed: '0' }];
        return [{ balance: 35000 }];
      });
    }

    // bankBuzz refuses an amount outside the limits instead of lowering it: the user confirmed
    // that exact amount (civitai/civitai#11333).
    // Bankable remaining 40,000 (snapshot 30,000 + earned 10,000), cap 625,000: the bankable
    // amount is the limit, and it is the same for either account.
    describe.each(['yellow', 'green'] as const)('%s Buzz', (buzzType) => {
      beforeEach(() => {
        mockBankableLedger({ snapshot: 30000, earned: 10000 });
      });

      it('banks a partial amount as asked', async () => {
        await expect(bankBuzz(userId, 25000, buzzType)).resolves.toEqual({
          banked: 25000,
          requested: 25000,
        });
        expect(mockCreateBuzzTransaction).toHaveBeenCalledTimes(1);
        expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
          expect.objectContaining({
            amount: 25000,
            fromAccountType: buzzType,
            type: TransactionType.Bank,
          })
        );
      });

      it('banks the full bankable amount', async () => {
        await expect(bankBuzz(userId, 40000, buzzType)).resolves.toEqual({
          banked: 40000,
          requested: 40000,
        });
        expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
          expect.objectContaining({ amount: 40000, fromAccountType: buzzType })
        );
      });

      it('refuses more than the bankable amount instead of banking less', async () => {
        await expect(bankBuzz(userId, 40001, buzzType)).rejects.toThrow(
          'You can bank at most 40,000 Buzz right now.'
        );
        expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
      });
    });

    it('with under the minimum bankable left, banks exactly that and refuses less', async () => {
      mockBankableLedger({ snapshot: 6000, earned: 0 });

      await expect(bankBuzz(userId, 5000, 'green')).rejects.toThrow(
        'Only your full remaining 6,000 Buzz can be banked right now.'
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();

      mockGetCounterPartyBuzzTransactions.mockReset();
      mockBankedAmounts(0, 0);
      await expect(bankBuzz(userId, 6000, 'green')).resolves.toEqual({
        banked: 6000,
        requested: 6000,
      });
    });

    it('refuses more than the tier cap when it is the lower limit', async () => {
      mockBankableLedger({ snapshot: 5_000_000, earned: 0 });
      mockGetCounterPartyBuzzTransactions.mockReset();
      mockBankedAmounts(0, 600000);

      await expect(bankBuzz(userId, 100000, 'yellow')).rejects.toThrow(
        'You can bank at most 25,000 Buzz right now.'
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    it('reads the balance and the bankable amount inside a per-user lock', async () => {
      mockBankableLedger({ snapshot: 30000, earned: 10000 });

      await bankBuzz(userId, 10000, 'yellow');

      const lockKey = `${REDIS_KEYS.CACHE_LOCKS}:creator-program:bank:${userId}`;
      const { set, eval: evalScript } = redisMock.redis;
      const acquire = set.mock.calls.findIndex(([key]: [string]) => key === lockKey);
      // The release is the script on the lock's key that, run for real against a lock held with
      // its own value, deletes it (a renewal on the same key leaves it).
      let release = -1;
      for (const [i, [script, opts]] of (
        evalScript.mock.calls as [string, { keys: string[]; arguments: string[] }][]
      ).entries()) {
        if (opts.keys[0] !== lockKey) continue;
        const lua = createLuaRedis(0);
        lua.setString(lockKey, opts.arguments[0]!);
        await lua.eval(script, opts);
        if (lua.string(lockKey) === undefined) {
          release = i;
          break;
        }
      }
      expect(acquire, 'lock acquired under the per-user key').toBeGreaterThanOrEqual(0);
      expect(release, 'lock released under the per-user key').toBeGreaterThanOrEqual(0);
      const acquiredAt = set.mock.invocationCallOrder[acquire];
      const releasedAt = evalScript.mock.invocationCallOrder[release];

      const bankableReads = mockClickhouse.$query.mock.calls.flatMap(([parts], i) =>
        (typeof parts === 'string' ? parts : (parts as string[]).join('')).includes('AS consumed')
          ? [mockClickhouse.$query.mock.invocationCallOrder[i]]
          : []
      );
      const reads = {
        balance: mockGetCounterPartyBuzzTransactions.mock.invocationCallOrder,
        bankable: bankableReads,
        deposit: mockCreateBuzzTransaction.mock.invocationCallOrder,
      };
      for (const [name, orders] of Object.entries(reads)) {
        expect(orders.length, `${name} was read`).toBeGreaterThan(0);
        expect(
          orders.filter((order) => order < acquiredAt || order > releasedAt),
          `${name} outside the lock`
        ).toEqual([]);
      }
    });

    it('refuses a deposit while another one for the same user holds the lock', async () => {
      mockBankableLedger({ snapshot: 30000, earned: 10000 });
      redisMock.redis.set.mockResolvedValueOnce(null);

      await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow(
        /Couldn't start your deposit/
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    // The display path can leave a total from before the last deposit in the cache.
    it('checks the cap against the live banked total, not a stale cached one', async () => {
      mockBankableLedger({ snapshot: 5_000_000, earned: 0 });
      mockFetchThroughCache.mockImplementation(async (key: string, fn: () => Promise<any>) =>
        key === `${REDIS_KEYS.CREATOR_PROGRAM.BANKED}:${userId}` ? { green: 0, yellow: 0 } : fn()
      );
      mockGetCounterPartyBuzzTransactions.mockReset();
      mockBankedAmounts(0, 600000);

      await expect(bankBuzz(userId, 100000, 'yellow')).rejects.toThrow(
        `You can bank at most 25,000 Buzz right now.`
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    it('nets the live banked total from the bankable amount, not a stale cached one', async () => {
      mockBankableLedger({ snapshot: 550000, earned: 0 });
      mockFetchThroughCache.mockImplementation(async (key: string, fn: () => Promise<any>) =>
        key === `${REDIS_KEYS.CREATOR_PROGRAM.BANKED}:${userId}` ? { green: 0, yellow: 0 } : fn()
      );
      mockGetCounterPartyBuzzTransactions.mockReset();
      mockBankedAmounts(0, 500000);

      await expect(bankBuzz(userId, 100000, 'yellow')).rejects.toThrow(
        'You can bank at most 50,000 Buzz right now.'
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    it('refuses to bank when the bankable amount cannot be read', async () => {
      mockClickhouse.$query.mockRejectedValue(new Error('clickhouse down'));

      await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow('clickhouse down');
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    describe('bought Buzz', () => {
      afterEach(() => {
        fliptFlags.boughtBankable = false;
      });

      it('banks bought Buzz only while the flag is on', async () => {
        mockBankableLedger({ snapshot: 0, earned: 10000, bought: 30000 });

        await expect(bankBuzz(userId, 40000, 'green')).rejects.toThrow(
          'You can bank at most 10,000 Buzz right now.'
        );
        expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();

        fliptFlags.boughtBankable = true;
        await bankBuzz(userId, 40000, 'green');
        expect(mockCreateBuzzTransaction).toHaveBeenLastCalledWith(
          expect.objectContaining({ amount: 40000, type: TransactionType.Bank })
        );
      });

      it('refuses to bank bought Buzz while the flag is off', async () => {
        mockBankableLedger({ snapshot: 0, earned: 0, bought: 30000 });

        await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow(/no bankable Buzz left/);
        expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
      });
    });

    it('rejects with a clear message when nothing bankable is left', async () => {
      mockBankableLedger({ snapshot: 0, earned: 0 });

      await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow(/no bankable Buzz left/);
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });
  });

  it('rejects banned users', async () => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(
      mockUser({ onboarding: OnboardingSteps.BannedCreatorProgram })
    );

    await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow();
  });

  it('rejects users without a valid membership', async () => {
    mockDbWrite.customerSubscription.findFirst.mockResolvedValue(null);

    await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow();
  });

  it('rejects users whose only active membership is free/founder tier', async () => {
    mockDbWrite.customerSubscription.findFirst.mockResolvedValue({
      product: { metadata: { tier: 'founder' } },
    });

    await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow();
  });

  describe('with less than the minimum deposit left under the cap', () => {
    beforeEach(() => {
      // 620,000 of the 625,000 cap banked: 5,000 left, under MIN_BANK_AMOUNT.
      mockGetCounterPartyBuzzTransactions.mockReset();
      mockBankedAmounts(0, 620000);
    });

    it('banks exactly the remainder', async () => {
      await expect(bankBuzz(userId, 5000, 'green')).resolves.toEqual({
        banked: 5000,
        requested: 5000,
      });
      expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 5000, fromAccountType: 'green' })
      );
    });

    it('refuses part of the remainder', async () => {
      await expect(bankBuzz(userId, 4000, 'green')).rejects.toThrow(
        'Only your full remaining 5,000 Buzz can be banked right now.'
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });

    it('refuses the minimum deposit instead of banking the remainder', async () => {
      await expect(bankBuzz(userId, 10000, 'yellow')).rejects.toThrow(
        'You can bank at most 5,000 Buzz right now.'
      );
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
    });
  });

  it('refuses less than the minimum deposit while more can be banked', async () => {
    await expect(bankBuzz(userId, 9999, 'yellow')).rejects.toThrow(
      'The minimum deposit is 10,000 Buzz.'
    );
    expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
  });

  it('busts banked and pool size caches after banking', async () => {
    await bankBuzz(userId, 10000, 'yellow');

    expect(mockBustFetchThroughCache).toHaveBeenCalledWith(
      `${REDIS_KEYS.CREATOR_PROGRAM.BANKED}:${userId}`
    );
    expect(mockBustFetchThroughCache).toHaveBeenCalledWith(REDIS_KEYS.CREATOR_PROGRAM.POOL_SIZE);
  });

  it('sends compensation pool update signal after banking', async () => {
    await bankBuzz(userId, 10000, 'yellow');

    expect(mockSignalClient.topicSend).toHaveBeenCalledWith(
      expect.objectContaining({
        target: 'creators-program:compensation-pool-update',
      })
    );
  });
});

// ─── extractBuzz ───────────────────────────────────────────────────────────────
describe('after the bankable-amount cutover, with ClickHouse failing', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockCapCache();
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 100000 }]);
    mockClickhouse.$query.mockImplementation(async (parts: string[] | string) => {
      const sql = typeof parts === 'string' ? parts : parts.join('');
      if (sql.includes('AS consumed')) throw new Error('clickhouse down');
      return [{ balance: 35000 }];
    });
  });
  afterEach(() => {
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
  });

  it('getBanked falls back to no bankable amount', async () => {
    mockBankedAmounts(0, 5000);

    const result = await getBanked(userId);

    expect(result.total).toBe(5000);
    expect(result.bankable).toBeNull();
  });

  it('extraction still works', async () => {
    mockSysRedis.get.mockResolvedValue('true');
    mockBankedAmounts(0, 50000);

    await extractBuzz(userId);

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ type: TransactionType.Extract, amount: 50000 })
    );
  });
});

describe('getBanked after the bankable-amount cutover', () => {
  beforeEach(() => {
    vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
    mockCapCache();
    mockClickhouse.$query.mockImplementation(async (parts: string[] | string) => {
      const sql = typeof parts === 'string' ? parts : parts.join('');
      if (sql.includes('AS balance')) return [{ balance: '30000' }];
      return [{ earned: '10000', consumed: '0' }];
    });
  });
  afterEach(() => {
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
  });

  it('reads the ledger through a short cache', async () => {
    mockBankedAmounts(0, 5000);

    const result = await getBanked(userId);

    expect(result.bankable).toEqual({
      snapshot: 30000,
      earned: 10000,
      spent: 0,
      consumed: 0,
      bought: 0,
      remaining: 35000,
      banked: 5000,
      shortfall: 0,
      boughtBankable: false,
    });
    expect(mockFetchThroughCache).toHaveBeenCalledWith(
      `${REDIS_KEYS.CREATOR_PROGRAM.BANKABLE}:${userId}`,
      expect.any(Function),
      { ttl: CacheTTL.sm }
    );
  });

  it('counts bought Buzz in remaining while the flag is on', async () => {
    mockClickhouse.$query.mockImplementation(async (parts: string[] | string) => {
      const sql = typeof parts === 'string' ? parts : parts.join('');
      if (sql.includes('AS balance')) return [{ balance: '30000' }];
      return [{ earned: '10000', bought: '20000', consumed: '0' }];
    });
    mockBankedAmounts(0, 5000);
    fliptFlags.boughtBankable = true;
    try {
      const result = await getBanked(userId);
      expect(result.bankable?.remaining).toBe(55000);
      expect(result.bankable?.boughtBankable).toBe(true);
    } finally {
      fliptFlags.boughtBankable = false;
    }
  });

  it('reads the ledger without waiting for the banked balance', async () => {
    let releaseBalance!: () => void;
    const balanceGate = new Promise<void>((resolve) => (releaseBalance = resolve));
    mockGetCounterPartyBuzzTransactions.mockImplementation(async () => {
      await balanceGate;
      return { counterPartyAccountType: 'yellow', totalBalance: 0 };
    });

    const banked = getBanked(userId);
    try {
      await vi.waitFor(() =>
        expect(mockFetchThroughCache).toHaveBeenCalledWith(
          `${REDIS_KEYS.CREATOR_PROGRAM.BANKABLE}:${userId}`,
          expect.any(Function),
          expect.anything()
        )
      );
    } finally {
      releaseBalance();
      await banked;
    }
  });

  // Only the ledger is cached: a deposit must show up in `remaining` without waiting it out.
  it('nets this month from the bank account on every read of a cached ledger', async () => {
    const cachedLedger = { snapshot: 30000, earned: 10000, consumed: 0 };
    mockFetchThroughCache.mockImplementation(async (key: string, fn: () => Promise<any>) =>
      key === `${REDIS_KEYS.CREATOR_PROGRAM.BANKABLE}:${userId}` ? cachedLedger : fn()
    );

    mockBankedAmounts(0, 5000);
    const before = await getBanked(userId);
    mockBankedAmounts(0, 25000);
    const after = await getBanked(userId);

    expect(before.bankable?.remaining).toBe(35000);
    expect(after.bankable?.remaining).toBe(15000);
  });
});

describe('getBankCap', () => {
  afterEach(() => {
    vi.setSystemTime(new Date('2026-04-15T12:00:00Z'));
  });

  const dayAfterCutover = new Date(BANKABLE_CUTOVER.getTime() + 24 * 60 * 60 * 1000);

  it('refills a cap cached before the cutover once the cutover has passed', async () => {
    vi.setSystemTime(dayAfterCutover);
    mockCachedObject.fetch
      .mockResolvedValueOnce({ [userId]: { ...defaultCap, countsCompensation: true } })
      .mockResolvedValueOnce({ [userId]: { ...defaultCap, cap: 100000 } });

    const caps = await getBankCap(userId);

    expect(mockCachedObject.bust).toHaveBeenCalledWith(userId);
    expect(caps[userId].cap).toBe(100000);
  });

  // Caps cached by the build before this one have no countsCompensation at all.
  it('refills a cached cap that predates the countsCompensation field', async () => {
    vi.setSystemTime(dayAfterCutover);
    const { countsCompensation: _, ...legacyCap } = defaultCap;
    mockCachedObject.fetch
      .mockResolvedValueOnce({ [userId]: legacyCap })
      .mockResolvedValueOnce({ [userId]: { ...defaultCap, cap: 100000 } });

    const caps = await getBankCap(userId);

    expect(mockCachedObject.bust).toHaveBeenCalledWith(userId);
    expect(caps[userId].cap).toBe(100000);
  });

  it('keeps a cap computed after the cutover', async () => {
    vi.setSystemTime(dayAfterCutover);
    mockCachedObject.fetch.mockResolvedValueOnce({ [userId]: defaultCap });

    const caps = await getBankCap(userId);

    expect(mockCachedObject.bust).not.toHaveBeenCalled();
    expect(caps[userId].cap).toBe(defaultCap.cap);
  });

  it('keeps a compensation-inclusive cap before the cutover', async () => {
    mockCachedObject.fetch.mockResolvedValueOnce({
      [userId]: { ...defaultCap, countsCompensation: true },
    });

    const caps = await getBankCap(userId);

    expect(mockCachedObject.bust).not.toHaveBeenCalled();
    expect(caps[userId].cap).toBe(defaultCap.cap);
  });
});

describe('extractBuzz', () => {
  beforeEach(() => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockCapCache();
    // Flip phases so extraction is active now
    mockSysRedis.get.mockResolvedValue('true');

    // getCompensationPool mocks (called after extraction for signal)
    mockClickhouse.$query.mockResolvedValue([{ balance: 35000 }]);
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 100000 }]);
  });

  it('extracts all banked buzz types back to their original type', async () => {
    mockBankedAmounts(30000, 50000);

    await extractBuzz(userId);

    // Should create extract transactions for both types
    const extractCalls = mockCreateBuzzTransaction.mock.calls.filter(
      (call: any[]) => call[0].type === TransactionType.Extract
    );
    expect(extractCalls).toHaveLength(2);

    // Green buzz goes back to green account
    const greenExtract = extractCalls.find((c: any[]) => c[0].toAccountType === 'green');
    expect(greenExtract).toBeDefined();
    expect(greenExtract![0].amount).toBe(30000);
    expect(greenExtract![0].fromAccountType).toBe('creatorProgramBank');

    // Yellow buzz goes back to yellow account
    const yellowExtract = extractCalls.find((c: any[]) => c[0].toAccountType === 'yellow');
    expect(yellowExtract).toBeDefined();
    expect(yellowExtract![0].amount).toBe(50000);
    expect(yellowExtract![0].fromAccountType).toBe('creatorProgramBank');
  });

  it('extracts the live banked total, not a stale cached one', async () => {
    mockFetchThroughCache.mockImplementation(async (key: string, fn: () => Promise<any>) =>
      key === `${REDIS_KEYS.CREATOR_PROGRAM.BANKED}:${userId}` ? { green: 0, yellow: 0 } : fn()
    );
    mockBankedAmounts(0, 50000);

    await extractBuzz(userId);

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ type: TransactionType.Extract, amount: 50000 })
    );
  });

  it('does nothing when no buzz is banked', async () => {
    mockBankedAmounts(0, 0);

    await extractBuzz(userId);

    expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
  });

  it('rejects banned users', async () => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(
      mockUser({ onboarding: OnboardingSteps.BannedCreatorProgram })
    );

    await expect(extractBuzz(userId)).rejects.toThrow();
  });

  it('no fee when total is within free tier (100k)', async () => {
    mockBankedAmounts(0, 100000);

    await extractBuzz(userId);

    const feeCalls = mockCreateBuzzTransaction.mock.calls.filter(
      (call: any[]) => call[0].type === TransactionType.Fee
    );
    expect(feeCalls).toHaveLength(0);
  });

  it('charges extraction fee when above free tier', async () => {
    // 200k yellow — first 100k free, next 100k at 5% = 5000 fee
    mockBankedAmounts(0, 200000);

    await extractBuzz(userId);

    const feeCalls = mockCreateBuzzTransaction.mock.calls.filter(
      (call: any[]) => call[0].type === TransactionType.Fee
    );
    expect(feeCalls).toHaveLength(1);
    expect(feeCalls[0][0].amount).toBe(5000);
    expect(feeCalls[0][0].fromAccountType).toBe('yellow');
  });

  it('distributes extraction fee proportionally across types', async () => {
    // 100k green + 200k yellow = 300k total
    // Fee on 300k: first 100k free, next 200k at 5% = 10000
    mockBankedAmounts(100000, 200000);

    await extractBuzz(userId);

    const feeCalls = mockCreateBuzzTransaction.mock.calls.filter(
      (call: any[]) => call[0].type === TransactionType.Fee
    );
    // Should have fees from both types proportionally
    expect(feeCalls.length).toBeGreaterThanOrEqual(1);
    const totalFee = feeCalls.reduce((sum: number, c: any[]) => sum + c[0].amount, 0);
    expect(totalFee).toBe(10000);
  });

  it('busts caches after extraction', async () => {
    mockBankedAmounts(0, 50000);

    await extractBuzz(userId);

    expect(mockBustFetchThroughCache).toHaveBeenCalledWith(
      `${REDIS_KEYS.CREATOR_PROGRAM.BANKED}:${userId}`
    );
    expect(mockBustFetchThroughCache).toHaveBeenCalledWith(REDIS_KEYS.CREATOR_PROGRAM.POOL_SIZE);
  });
});

// ─── getCompensationPool ───────────────────────────────────────────────────────
describe('getCompensationPool', () => {
  it('returns unified pool value, size, and phases for a specific month', async () => {
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 2000000 }]); // pool forecast
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // pool size

    const result = await getCompensationPool({ month: new Date('2025-04-01') });

    expect(result.value).toBeDefined();
    expect(result.size.current).toBe(1000000);
    expect(result.phases).toBeDefined();
    expect(result.phases.bank).toBeDefined();
    expect(result.phases.extraction).toBeDefined();
  });

  it('clamps forecasted size to current once the banking deadline has passed', async () => {
    // System time is pinned to 2026-04-15; the 2025-04 cycle's banking phase is long closed.
    // getPoolForecast is last month's net banked total: 2M > 1M current.
    // Pool value is kept small (5k -> $400 after taxes/portion) so the per-buzz value stays under the
    // $1/1000 cap — otherwise both projections pin to the cap and the closing-condition assertion below
    // can't tell clamped from unclamped.
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 5000 }]) // pool value -> $400, below the cap at this size
      .mockResolvedValueOnce([{ balance: 2000000 }]); // last month banked 2M, above current
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // pool size (current)

    const pool = await getCompensationPool({ month: new Date('2025-04-01') });

    expect(pool.size.current).toBe(1000000);
    expect(pool.size.forecasted).toBe(1000000);
    // Closing condition: after the deposit deadline the forecast can't fall below the banked value.
    // Reverting the clamp (forecasted stays 2M) drops the forecast to $200 vs the current $400 and fails.
    const banked = pool.size.current;
    expect(getForecastedValue(banked, pool)).toBeGreaterThanOrEqual(getCurrentValue(banked, pool));
  });

  it('leaves forecasted size untouched during the banking phase', async () => {
    // 2026-04 cycle: banking runs 1st–27th and the pinned clock is the 15th, so it's still open.
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 2000000 }]); // last month banked 2M, above current
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // pool size (current)

    const pool = await getCompensationPool({ month: new Date('2026-04-01') });

    expect(pool.size.forecasted).toBe(2000000);
  });

  it('leaves forecasted untouched on the cached (no-month) path before the deadline', async () => {
    // No month -> cached current-month path; the April 2026 banking window is still open on the pinned clock.
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 2000000 }]); // last month banked 2M, above current
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // pool size (current)

    const pool = await getCompensationPool({});

    expect(pool.size.current).toBe(1000000);
    expect(pool.size.forecasted).toBe(2000000);
  });

  it("forecasts from last month's net banked pool account (#9981, docs/features/creator-program.md)", async () => {
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 2000000 }]); // last month banked
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]);

    await getCompensationPool({ month: new Date('2026-04-01') });

    const forecastSql = mockClickhouse.$query.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes('creatorProgramBank'));
    expect(forecastSql).toContain('toAccountId = 202603');
    expect(forecastSql).toContain('fromAccountId = 202603');
  });

  it('never forecasts a smaller pool than is already banked (#9981)', async () => {
    // Banking still open (pinned clock 2026-04-15); this month has outgrown last month's 500k.
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 500000 }]); // last month banked
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // current

    const pool = await getCompensationPool({ month: new Date('2026-04-01') });

    expect(pool.size.forecasted).toBe(1000000);
  });

  it('floors the forecast at current on the cached (no-month) path too (#9981)', async () => {
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 50000 }]) // pool value
      .mockResolvedValueOnce([{ balance: 500000 }]); // last month banked
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 1000000 }]); // current

    const pool = await getCompensationPool({});

    expect(pool.size.forecasted).toBe(1000000);
  });

  it('uses cache for current month queries', async () => {
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 0 }]);
    mockClickhouse.$query.mockResolvedValue([{ balance: 0 }]);

    await getCompensationPool({});

    // fetchThroughCache should be called for pool value and forecast (not size)
    expect(mockFetchThroughCache).toHaveBeenCalledWith(
      REDIS_KEYS.CREATOR_PROGRAM.POOL_VALUE,
      expect.any(Function),
      expect.any(Object)
    );
    expect(mockFetchThroughCache).toHaveBeenCalledWith(
      REDIS_KEYS.CREATOR_PROGRAM.POOL_FORECAST,
      expect.any(Function),
      expect.any(Object)
    );
  });
});

// ─── withdrawCash ──────────────────────────────────────────────────────────────
describe('withdrawCash', () => {
  beforeEach(() => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValue({
      userId,
      tipaltiPaymentsEnabled: true,
      tipaltiWithdrawalMethod: 'Wire',
    });
    mockDbWrite.cashWithdrawal.create.mockResolvedValue({ id: 'withdrawal-1' });
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockResolvedValue({ metadata: {} });
    mockDbWrite.$executeRaw.mockResolvedValue(1);
  });

  it('rejects banned users', async () => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValueOnce(
      mockUser({ onboarding: OnboardingSteps.BannedCreatorProgram })
    );

    await expect(withdrawCash(userId, 10000)).rejects.toThrow();
  });

  it('rejects amounts below minimum', async () => {
    // getCash uses userCashCache (createCachedObject), not fetchThroughCache
    mockCachedObject.fetch.mockResolvedValueOnce({
      [userId]: {
        id: userId,
        status: 'ready',
        ready: 100000,
        pending: 0,
        withdrawn: 0,
        paymentMethod: 'Wire',
      },
    });

    await expect(withdrawCash(userId, 100)).rejects.toThrow('below minimum');
  });

  it('rejects users without payment setup', async () => {
    mockCachedObject.fetch.mockResolvedValueOnce({
      [userId]: {
        id: userId,
        status: 'ready',
        ready: 100000,
        pending: 0,
        withdrawn: 0,
        paymentMethod: 'Wire',
      },
    });
    mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValueOnce({
      userId,
      tipaltiPaymentsEnabled: false,
      tipaltiWithdrawalMethod: 'Wire',
    });

    await expect(withdrawCash(userId, 10000)).rejects.toThrow('not payable');
  });

  describe('with a payout-review hold', () => {
    let table: ReturnType<typeof installPayoutReviewTable>;
    beforeEach(() => {
      table = installPayoutReviewTable();
      mockDbWrite.user.findUnique.mockResolvedValueOnce({ id: userId });
      mockCachedObject.fetch.mockResolvedValue({
        [userId]: {
          id: userId,
          status: 'ready',
          ready: 100000,
          pending: 0,
          withdrawn: 0,
          paymentMethod: 'ACH',
        },
      });
      // WITHDRAWAL_FEES has no 'Wire' entry, so the success half needs a supported method.
      mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValue({
        userId,
        tipaltiPaymentsEnabled: true,
        tipaltiWithdrawalMethod: 'ACH',
      });
      mockPayToTipaltiAccount.mockResolvedValue({ paymentBatchId: 'b-1', paymentRefCode: 'r-1' });
    });
    afterEach(() => table.uninstall());

    it('refuses while the hold is open and pays out once it is cleared', async () => {
      const hold = await openPayoutHold(
        { userId, ground: 'investigation', reason: 'test hold' },
        'user:1'
      );

      await expect(withdrawCash(userId, 10000)).rejects.toThrow('on hold');
      expect(mockCreateBuzzTransaction).not.toHaveBeenCalled();
      expect(mockDbWrite.cashWithdrawal.create).not.toHaveBeenCalled();
      expect(mockPayToTipaltiAccount).not.toHaveBeenCalled();

      await decidePayoutReview(
        { id: hold.id, userId, period: hold.period, action: 'clear', version: hold.version },
        'user:1'
      );

      await withdrawCash(userId, 10000);
      expect(mockDbWrite.cashWithdrawal.create).toHaveBeenCalledTimes(1);
      expect(mockPayToTipaltiAccount).toHaveBeenCalledTimes(1);
    });
  });

  describe('when the Tipalti payment fails after the burn', () => {
    const readyCash = {
      [userId]: {
        id: userId,
        status: 'ready',
        ready: 100000,
        pending: 0,
        withdrawn: 0,
        paymentMethod: 'ACH',
      },
    };
    const conflict = () =>
      new TRPCError({
        code: 'BAD_REQUEST',
        message: 'conflict',
        cause: new BuzzApiError(409, 'x'),
      });
    const canceled = () =>
      mockDbWrite.$executeRaw.mock.calls.some(([strings]) =>
        (strings as unknown as string[]).join('?').includes("status = 'Canceled'")
      );

    beforeEach(() => {
      mockCachedObject.fetch.mockResolvedValue(readyCash);
      mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValue({
        userId,
        tipaltiPaymentsEnabled: true,
        tipaltiWithdrawalMethod: 'ACH',
      });
      mockCreateBuzzTransaction.mockResolvedValueOnce({ transactionId: 'tx-burn' });
      mockPayToTipaltiAccount.mockRejectedValueOnce(new Error('tipalti down'));
      mockRefundTransaction.mockReset();
      mockGetTransactionByExternalId.mockReset().mockResolvedValue(null);
    });

    it('cancels the withdrawal when the refund answers 200 (a repeat, as Buzz answers today)', async () => {
      mockRefundTransaction.mockResolvedValue({ transactionId: 'tx-burn' });

      await expect(withdrawCash(userId, 10000)).rejects.toThrow('tipalti down');

      expect(mockRefundTransaction.mock.calls[0]?.[0]).toBe('tx-burn');
      expect(canceled()).toBe(true);
    });

    it('cancels the withdrawal when the refund answers 409 and the refund is on the ledger', async () => {
      mockRefundTransaction.mockRejectedValue(conflict());
      mockGetTransactionByExternalId.mockImplementation(async (id: string) =>
        id === 'refund-tx-burn' ? { externalTransactionId: id } : null
      );

      await expect(withdrawCash(userId, 10000)).rejects.toThrow('tipalti down');

      expect(canceled()).toBe(true);
    });

    it('does not cancel when a 409 has no refund on the ledger behind it', async () => {
      mockRefundTransaction.mockRejectedValue(conflict());

      await expect(withdrawCash(userId, 10000)).rejects.toThrow('conflict');

      expect(canceled()).toBe(false);
    });
  });
});

// ─── updateCashWithdrawal refunds ─────────────────────────────────────────────────
// Fakes the Buzz ledger (by external id). The CashWithdrawal row lives in an in-process Postgres, so
// the shipped claim, release and status SQL decide who refunds.
describe('updateCashWithdrawal refunds', () => {
  type Row = { status: string; note: string | null; metadata: Record<string, unknown> };
  let pg: PGlite;
  let ledger: Set<string>;
  let writes: { status: string; metadata: Record<string, unknown> }[];
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

  const stored = async () =>
    (
      await pg.query<Row>(
        `SELECT status, note, metadata FROM "CashWithdrawal" WHERE id = 'withdrawal-1'`
      )
    ).rows[0];
  const seed = async (
    status: string,
    metadata: Record<string, unknown> = {},
    note: string | null = null
  ) => {
    await pg.query(`DELETE FROM "CashWithdrawal"`);
    await pg.query(
      `INSERT INTO "CashWithdrawal" (id, "userId", "transactionId", amount, status, note, metadata)
       VALUES ('withdrawal-1', $1, 'tx-burn', 9500, $2, $3, $4)`,
      [userId, status, note, JSON.stringify(metadata)]
    );
  };
  const setStoredClaim = (at: string | null) =>
    at
      ? pg.query(
          `UPDATE "CashWithdrawal" SET metadata = metadata || jsonb_build_object('refundClaimedAt', $1::text)`,
          [at]
        )
      : pg.query(`UPDATE "CashWithdrawal" SET metadata = metadata - 'refundClaimedAt'`);
  const refunds = () =>
    mockCreateBuzzTransaction.mock.calls.filter(
      ([input]) => (input as { type?: TransactionType }).type === TransactionType.Refund
    );
  const recordedStatus = () => writes.map((w) => w.status);

  beforeAll(async () => {
    pg = new PGlite();
    const statuses = Object.values(CashWithdrawalStatus)
      .map((s) => `'${s}'`)
      .join(', ');
    await pg.exec(`
      CREATE TYPE "CashWithdrawalStatus" AS ENUM (${statuses});
      CREATE TABLE "CashWithdrawal" (
        id text PRIMARY KEY, "userId" int NOT NULL, "transactionId" text UNIQUE, amount int NOT NULL,
        status "CashWithdrawalStatus" NOT NULL, note text, metadata jsonb NOT NULL DEFAULT '{}',
        "updatedAt" timestamp(3)
      );
    `);
  });
  afterAll(() => pg.close());

  beforeEach(() => {
    ledger = new Set();
    writes = [];
    mockGetTransactionByExternalId
      .mockReset()
      .mockImplementation(async (id: string) =>
        ledger.has(id) ? { externalTransactionId: id } : null
      );
    mockCreateBuzzTransaction.mockImplementation(
      async (input: { type?: TransactionType; externalTransactionId?: string }) => {
        if (input.type !== TransactionType.Refund) return { transactionId: 'tx-burn' };
        if (input.externalTransactionId) ledger.add(input.externalTransactionId);
        return { transactionId: 'tx-refund' };
      }
    );
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockImplementation(
      async ({ where }: { where: { id: string } }) =>
        (
          await pg.query(
            `SELECT id, "userId", status, "transactionId", amount, metadata
             FROM "CashWithdrawal" WHERE id = $1`,
            [where.id]
          )
        ).rows[0] ?? null
    );
    const raw = pgliteRaw(pg);
    mockDbWrite.$executeRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const affected = await raw.executeRaw(strings, ...values);
        if (strings.join('').includes('::"CashWithdrawalStatus"')) {
          const { status, metadata } = await stored();
          writes.push({ status, metadata });
        }
        return affected;
      }
    );
  });

  afterEach(() => {
    mockCreateBuzzTransaction.mockReset().mockResolvedValue({ transactionId: 'tx-123' });
    mockDbWrite.$executeRaw.mockReset();
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockReset();
    mockGetTransactionByExternalId.mockReset().mockResolvedValue(null);
    mockRefundTransaction.mockReset().mockResolvedValue(undefined);
  });

  it('claims and refunds a withdrawal no caller has claimed yet', async () => {
    await seed('Scheduled');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected' });

    expect(refunds()).toHaveLength(1);
    expect((await stored()).metadata.refundClaimedAt).toEqual(expect.any(String));
  });

  it('refunds once when a send that failed is later errored by Tipalti', async () => {
    // The send times out; withdrawCash refunds through Buzz's refund endpoint, which records
    // refund-<transactionId>.
    mockCachedObject.fetch.mockResolvedValue({
      [userId]: { id: userId, status: 'ready', ready: 100000, pending: 0, withdrawn: 0 },
    });
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValue({
      userId,
      tipaltiPaymentsEnabled: true,
      tipaltiWithdrawalMethod: 'ACH',
    });
    mockDbWrite.cashWithdrawal.create.mockResolvedValue({ id: 'withdrawal-1' });
    await seed('InternalValue');
    mockPayToTipaltiAccount.mockRejectedValueOnce(new Error('timeout'));
    mockRefundTransaction.mockImplementation(async (id: string) => {
      ledger.add(`refund-${id}`);
      return { transactionId: id };
    });
    await expect(withdrawCash(userId, 10000)).rejects.toThrow('timeout');
    expect(mockRefundTransaction.mock.calls.map(([id]) => id)).toEqual(['tx-burn']);

    // Tipalti had accepted the payment after all, approved and scheduled it, then it failed.
    await seed('Scheduled');
    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected' });

    expect(refunds()).toEqual([]);
    expect(recordedStatus()).toEqual(['Rejected']);
  });

  it('does not refund again a withdrawal whose row records an earlier refund', async () => {
    // Rows refunded under the old bare-id key always stored refundTransactionId; that stored
    // value alone must stop a second refund.
    await seed('Paid', { refundTransactionId: 'tx-old-refund' });

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' });

    expect(refunds()).toEqual([]);
    expect(recordedStatus()).toEqual(['Canceled']);
  });

  // Deliberate: the ledger lookup route may also resolve a transaction by its own id, so asking
  // it for the bare burn id could read every burn as refunded and withhold every refund.
  it('never asks the ledger about the bare burn transaction id', async () => {
    await seed('Scheduled');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected' });

    expect(mockGetTransactionByExternalId.mock.calls.map(([id]) => id)).not.toContain('tx-burn');
    expect(refunds()).toHaveLength(1);
  });

  it('records a move from Rejected to Canceled without a second refund', async () => {
    await seed('Scheduled');
    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected' });
    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' });

    expect(refunds()).toHaveLength(1);
    expect(recordedStatus()).toEqual(['Rejected', 'Canceled']);
    expect(writes[0].metadata.refundTransactionId).toBe('tx-refund');
  });

  it('refunds once when two cancels arrive together, and refuses the other', async () => {
    await seed('Scheduled');

    const results = await Promise.allSettled([
      updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' }),
      updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' }),
    ]);

    // Both read the ledger before either refunded, so only the claim can stop the second.
    expect(mockGetTransactionByExternalId).toHaveBeenCalledTimes(2);
    expect(refunds()).toHaveLength(1);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('releases the claim when the refund fails, so a retry can refund', async () => {
    await seed('Scheduled');
    mockCreateBuzzTransaction.mockRejectedValueOnce(new Error('buzz down'));

    await expect(
      updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' })
    ).rejects.toThrow('buzz down');
    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' });

    expect(refunds()).toHaveLength(2);
    expect(ledger.has('refund-tx-burn')).toBe(true);
  });

  it('takes over a claim left by a caller that died, and refuses a live one', async () => {
    await seed('Scheduled', { refundClaimedAt: minutesAgo(1) });
    await expect(
      updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' })
    ).rejects.toThrow('already in progress');
    expect(refunds()).toEqual([]);

    await seed('Scheduled', { refundClaimedAt: minutesAgo(20) });
    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Canceled' });
    expect(refunds()).toHaveLength(1);
  });

  it('does not write back a claim it read but did not take', async () => {
    // Read while another caller held the claim; that caller then failed and released it.
    await seed('Scheduled', { refundClaimedAt: minutesAgo(1) });
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockImplementationOnce(async () => {
      const read = { id: 'withdrawal-1', userId, status: 'Scheduled', transactionId: 'tx-burn' };
      await setStoredClaim(null);
      return { ...read, amount: 9500, metadata: { refundClaimedAt: minutesAgo(1) } };
    });

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Submitted' });

    expect((await stored()).metadata).not.toHaveProperty('refundClaimedAt');
  });

  // An overwrite here would wipe a refund claim another caller stored after this one read the row.
  it('keeps a claim stored between the read and the status write', async () => {
    await seed('Scheduled');
    const claimedAt = minutesAgo(0);
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockImplementationOnce(async () => {
      await setStoredClaim(claimedAt);
      return {
        id: 'withdrawal-1',
        userId,
        status: 'Scheduled',
        transactionId: 'tx-burn',
        amount: 9500,
        metadata: {},
      };
    });

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Submitted' });

    expect((await stored()).metadata.refundClaimedAt).toBe(claimedAt);
  });

  it('keeps the stored note when the update omits one', async () => {
    await seed('Scheduled', {}, 'held for review');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Submitted' });

    expect(await stored()).toMatchObject({ status: 'Submitted', note: 'held for review' });
  });

  it('refunds even when the caller passes a refund id in metadata', async () => {
    await seed('Scheduled');

    await updateCashWithdrawal({
      withdrawalId: 'withdrawal-1',
      status: 'Rejected',
      metadata: { refundTransactionId: 'forged' },
    });

    expect(refunds()).toHaveLength(1);
    expect(writes[0].metadata.refundTransactionId).toBe('tx-refund');
  });

  it('refunds the withdrawal less Tipalti fees and records the fees once', async () => {
    await seed('Scheduled');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected', fees: 100 });

    expect(refunds().map(([input]) => (input as { amount: number }).amount)).toEqual([9400]);
    expect(mockDbWrite.cashWithdrawal.create).toHaveBeenCalledTimes(1);
    expect(mockDbWrite.cashWithdrawal.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: 'FailedFee',
        amount: 100,
        transactionId: 'tx-refund',
      }),
    });
  });

  // withdrawCash's failure path refunds the same burn through Buzz's refund endpoint, recorded
  // as refund-<transactionId>. Both paths must use that one id. Do not change it without
  // changing that path and isWithdrawalBurnRefunded too.
  it('refunds under the same external id as the withdrawCash failure path', async () => {
    await seed('InternalValue');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Rejected' });

    expect(
      refunds().map(([input]) => (input as { externalTransactionId: string }).externalTransactionId)
    ).toEqual(['refund-tx-burn']);
  });

  it('logs an error when a refunded withdrawal is later reported paid', async () => {
    // Refunded by withdrawCash, then approved and scheduled before Tipalti reports it paid.
    ledger.add('refund-tx-burn');
    await seed('Scheduled');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Paid' });

    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'cash-withdrawal-paid-after-refund',
        withdrawalId: 'withdrawal-1',
      })
    );
    expect(recordedStatus()).toEqual(['Paid']);
  });

  it('still records Paid when the ledger cannot be read for the paid-after-refund check', async () => {
    await seed('Scheduled');
    mockGetTransactionByExternalId.mockRejectedValue(new Error('buzz down'));

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Paid' });

    expect((await stored()).status).toBe('Paid');
  });

  it('does not log paid-after-refund when a withdrawal that was never refunded is paid', async () => {
    await seed('Scheduled');

    await updateCashWithdrawal({ withdrawalId: 'withdrawal-1', status: 'Paid' });

    expect(loggingMock.logToAxiom).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'cash-withdrawal-paid-after-refund' })
    );
    expect(recordedStatus()).toEqual(['Paid']);
  });
});

// ─── ensureWithdrawalRefCode ───────────────────────────────────────────────────
// Tipalti refuses a second payment under a refCode it has seen; that guard only holds if a
// withdrawal is always sent under the code it was first given. Do not make this regenerate.
describe('ensureWithdrawalRefCode', () => {
  let storedCode: string | undefined;
  const isRefCodeWrite = (strings: unknown) =>
    (strings as string[]).join('?').includes("'paymentRefCode'");

  beforeEach(() => {
    storedCode = undefined;
    mockDbWrite.cashWithdrawal.findUniqueOrThrow.mockImplementation(async () => ({
      metadata: storedCode ? { paymentRefCode: storedCode } : {},
    }));
    mockDbWrite.cashWithdrawal.count.mockResolvedValue(0);
    mockDbWrite.$executeRaw.mockImplementation(async (strings: unknown, ...values: unknown[]) => {
      if (!isRefCodeWrite(strings) || storedCode) return 0;
      storedCode = values[0] as string;
      return 1;
    });
  });

  it('gives a second send for one withdrawal the identical code', async () => {
    const first = await ensureWithdrawalRefCode('withdrawal-1', 1234567);
    const second = await ensureWithdrawalRefCode('withdrawal-1', 1234567);

    expect(second).toBe(first);
    expect(mockDbWrite.$executeRaw.mock.calls.filter(([s]) => isRefCodeWrite(s))).toHaveLength(1);
  });

  it('stores a code only on a row that has none, so a code already sent is never replaced', async () => {
    await ensureWithdrawalRefCode('withdrawal-1', 1234567);

    const [strings, ...values] = mockDbWrite.$executeRaw.mock.calls.find(([s]) =>
      isRefCodeWrite(s)
    )!;
    const text = (strings as unknown as string[]).join('?');
    expect(text).toMatch(/WHERE id = \? AND \(metadata->>'paymentRefCode'\) IS NULL/);
    expect(values).toContain('withdrawal-1');
  });

  it('uses the code a concurrent caller stored first when its own write loses', async () => {
    const winner = 'CW1234567_win00';
    mockDbWrite.cashWithdrawal.findUniqueOrThrow
      .mockResolvedValueOnce({ metadata: {} })
      .mockResolvedValueOnce({ metadata: { paymentRefCode: winner } });
    mockDbWrite.$executeRaw.mockResolvedValueOnce(0);

    await expect(ensureWithdrawalRefCode('withdrawal-1', 1234567)).resolves.toBe(winner);
  });

  it('reuses a code already stored on the row without generating one', async () => {
    storedCode = 'CW1234567_cm7o3q';

    await expect(ensureWithdrawalRefCode('withdrawal-1', 1234567)).resolves.toBe(storedCode);
    expect(mockDbWrite.cashWithdrawal.count).not.toHaveBeenCalled();
    expect(mockDbWrite.$executeRaw).not.toHaveBeenCalled();
  });

  it("draws again when the candidate is already one of the user's codes", async () => {
    mockDbWrite.cashWithdrawal.count.mockResolvedValueOnce(1).mockResolvedValue(0);

    const code = await ensureWithdrawalRefCode('withdrawal-1', 1234567);

    const checked = mockDbWrite.cashWithdrawal.count.mock.calls.map(
      ([arg]) => (arg as { where: { userId: number; metadata: { equals: string } } }).where
    );
    expect(checked.map((where) => where.userId)).toEqual([1234567, 1234567]);
    expect(code).toBe(checked[1].metadata.equals);
  });

  it('withdrawCash stores the code before sending it to Tipalti', async () => {
    mockCachedObject.fetch.mockResolvedValue({
      [userId]: {
        id: userId,
        status: 'ready',
        ready: 100000,
        pending: 0,
        withdrawn: 0,
        paymentMethod: 'ACH',
      },
    });
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.userPaymentConfiguration.findUnique.mockResolvedValue({
      userId,
      tipaltiPaymentsEnabled: true,
      tipaltiWithdrawalMethod: 'ACH',
    });
    mockDbWrite.cashWithdrawal.create.mockResolvedValue({ id: 'withdrawal-1' });
    let sentCode: string | undefined;
    let storedWhenSent: string | undefined;
    mockPayToTipaltiAccount.mockImplementationOnce(async ({ requestId }: { requestId: string }) => {
      sentCode = requestId;
      storedWhenSent = storedCode;
      return { paymentBatchId: 'batch-1', paymentRefCode: requestId };
    });

    await withdrawCash(userId, 10000);

    expect(sentCode).toBeDefined();
    expect(storedWhenSent).toBe(sentCode);
  });
});

// ─── getPoolParticipantsV2 ───────────────────────────────────────────────────────
describe('getPoolParticipantsV2', () => {
  const month = new Date('2026-06-15T12:00:00Z');
  const monthAccount = 202606;

  it('sums duplicate per-buzz-type contributor rows into a single participant', async () => {
    // A creator who banked both green and yellow is returned as two rows with the same userId.
    // These must collapse to one participant so the distribute job emits a single grant covering
    // both types (regression: duplicate rows produced two grants sharing an externalTransactionId
    // and the second was dropped, paying the creator for only one buzz type).
    mockGetTopContributors.mockResolvedValueOnce({
      [monthAccount]: [
        { userId: 4944, amount: 151798 }, // yellow
        { userId: 4944, amount: 100482 }, // green
        { userId: 999, amount: 50000 },
      ],
    });
    mockDbWrite.$queryRaw.mockResolvedValueOnce([]); // no banned participants

    const participants = await getPoolParticipantsV2(month, false);

    const alex = participants.filter((p) => p.userId === 4944);
    expect(alex).toHaveLength(1);
    expect(alex[0].amount).toBe(252280);
    expect(participants).toHaveLength(2);
    // Upstream contributor order is preserved (the distribute pool-depletion cutoff depends on it).
    expect(participants.map((p) => p.userId)).toEqual([4944, 999]);
  });

  it('drops banned participants after summing', async () => {
    mockGetTopContributors.mockResolvedValueOnce({
      [monthAccount]: [
        { userId: 4944, amount: 100000 },
        { userId: 4944, amount: 50000 },
        { userId: 999, amount: 50000 },
      ],
    });
    mockDbWrite.$queryRaw.mockResolvedValueOnce([{ userId: 4944 }]); // 4944 banned

    const participants = await getPoolParticipantsV2(month, false);

    expect(participants).toHaveLength(1);
    expect(participants[0].userId).toBe(999);
  });
});

// ─── Unified pool invariants ───────────────────────────────────────────────────
describe('unified pool invariants', () => {
  beforeEach(() => {
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.customerSubscription.findFirst.mockResolvedValue({
      product: { metadata: { tier: 'silver' } },
    });
    mockCapCache();
    mockBankedAmounts(0, 0);
    mockClickhouse.$query.mockResolvedValue([{ balance: 35000 }]);
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 100000 }]);
  });

  it('both yellow and green buzz bank into creatorProgramBank', async () => {
    await bankBuzz(userId, 10000, 'green');

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        fromAccountType: 'green',
        toAccountType: 'creatorProgramBank',
        type: TransactionType.Bank,
      })
    );

    vi.clearAllMocks();
    mockDbWrite.user.findFirstOrThrow.mockResolvedValue(mockUser());
    mockDbWrite.customerSubscription.findFirst.mockResolvedValue({
      product: { metadata: { tier: 'silver' } },
    });
    mockCapCache();
    mockBankedAmounts(0, 0);
    mockClickhouse.$query.mockResolvedValue([{ balance: 35000 }]);
    mockGetUserBuzzAccount.mockResolvedValue([{ balance: 100000 }]);

    await bankBuzz(userId, 10000, 'yellow');

    expect(mockCreateBuzzTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        fromAccountType: 'yellow',
        toAccountType: 'creatorProgramBank',
        type: TransactionType.Bank,
      })
    );
  });

  it('pool size queries single creatorProgramBank account', async () => {
    mockClickhouse.$query
      .mockResolvedValueOnce([{ balance: 35000 }])
      .mockResolvedValueOnce([{ balance: 1000000 }]);
    mockGetUserBuzzAccount.mockResolvedValueOnce([{ balance: 500000 }]);

    const pool = await getCompensationPool({ month: new Date('2025-04-01') });

    expect(mockGetUserBuzzAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        accountType: 'creatorProgramBank',
      })
    );
    expect(pool.size.current).toBe(500000);
  });

  it('extraction refunds each buzz type to its original account', async () => {
    // Flip phases so extraction is active now (covers start of month to L-3)
    mockSysRedis.get.mockResolvedValue('true');
    mockCapCache();
    // Need fresh counterparty mocks (beforeEach ones may be consumed by bankBuzz tests)
    mockGetCounterPartyBuzzTransactions.mockReset();
    mockGetCounterPartyBuzzTransactions
      .mockResolvedValueOnce({ counterPartyAccountType: 'green', totalBalance: 20000 })
      .mockResolvedValueOnce({ counterPartyAccountType: 'yellow', totalBalance: 80000 });

    await extractBuzz(userId);

    const allCalls = mockCreateBuzzTransaction.mock.calls;
    const extractCalls = allCalls.filter((call: any[]) => call[0].type === TransactionType.Extract);

    expect(extractCalls).toHaveLength(2);
    const greenRefund = extractCalls.find((c: any[]) => c[0].toAccountType === 'green');
    const yellowRefund = extractCalls.find((c: any[]) => c[0].toAccountType === 'yellow');

    expect(greenRefund![0].amount).toBe(20000);
    expect(yellowRefund![0].amount).toBe(80000);
  });
});
