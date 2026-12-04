import { describe, it, expect, vi, beforeEach } from 'vitest';
import { answerSendableImages } from '~/__tests__/mocks/sendable-images';
import type * as PrizeService from '~/server/services/prize.service';
import type * as FliptClient from '~/server/flipt/client';
import type * as ChallengeMetrics from '~/server/prom/challenge.metrics';
import client from 'prom-client';
import {
  freshPersistedWinner,
  winnersVia,
} from '~/server/games/daily-challenge/__tests__/persisted-winner.fixture';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbReadQueryRaw = dbMock.dbRead.$queryRaw;
const mockDbReadChallengeFindUnique = dbMock.dbRead.challenge.findUnique;
const mockDbWriteQueryRaw = dbMock.dbWrite.$queryRaw;
const mockDbWriteExecuteRaw = dbMock.dbWrite.$executeRaw;
const mockDbWriteChallengeUpdate = dbMock.dbWrite.challenge.update;
const mockDbWriteChallengeFindUnique = dbMock.dbWrite.challenge.findUnique;
dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
dbMock.dbWrite.challenge.update.mockResolvedValue(undefined);
dbMock.dbWrite.challenge.findUnique.mockResolvedValue({
  prizePool: 0,
  prizeDistribution: null,
});

// Regression coverage for the SCHEDULED-JOB challenge completion telemetry.
//
// The bug this locks down: `challenge_completed_total` and `challenge_prize_paid_buzz_total` were
// only emitted from `endChallengeAndPickWinners` (the manual/moderator tRPC path). The daily job's
// own two completion sites in `pickWinnersForChallenge` — the zero-entries completion and the
// winners completion — emitted nothing, so both counters stayed permanently empty in production
// even while challenges completed and prizes were paid. Removing either emit must fail this file.
//
// The metrics module is spied THROUGH to the real implementation (not stubbed out), so every
// assertion below is backed by both the spy call AND the real prom-client series — a missing emit
// shows up as an ABSENT series, never as a helper's `?? 0` default.
//
// Mocking mirrors challenge-degenerate-winners.test.ts: `~/server/events` is stubbed to cut its
// heavy transitive chain, everything touching DB/LLM/buzz is mocked at the module boundary.

const {
  mockGetChallengeConfig,
  mockGetJudgingConfig,
  mockEndChallenge,
  mockGetActiveChallenges,
  mockGenerateWinners,
  mockClaimChallengeForCompletion,
  mockGetExistingWinnersForRetry,
  mockResolveEventContext,
  mockChallengeClaimStillHeld,
  mockClaimChallengeSettlement,
  mockCompleteChallengeIfClaimHeld,
  mockRefundUserChallengeFunds,
  mockCreateNotification,
  mockCreateChallengeWinner,
  mockGetChallengeById,
  mockCreatePrizes,
  mockGetChallengeBuzzType,
  mockSendChallengeResultsNotification,
} = vi.hoisted(() => ({
  mockGetChallengeConfig: vi.fn(),
  mockGetJudgingConfig: vi.fn(),
  mockEndChallenge: vi.fn().mockResolvedValue(undefined),
  mockGetActiveChallenges: vi.fn(),
  mockGenerateWinners: vi.fn(),
  mockClaimChallengeForCompletion: vi.fn().mockResolvedValue('2026-07-29T12:00:00.000Z'),
  mockGetExistingWinnersForRetry: vi.fn().mockResolvedValue([]),
  mockResolveEventContext: vi.fn().mockResolvedValue(undefined),
  mockChallengeClaimStillHeld: vi.fn(),
  mockClaimChallengeSettlement: vi.fn(),
  mockCompleteChallengeIfClaimHeld: vi.fn(),
  mockRefundUserChallengeFunds: vi.fn().mockResolvedValue({ refundedEntries: 0 }),
  mockCreateNotification: vi.fn().mockResolvedValue(undefined),
  mockCreateChallengeWinner: vi.fn(),
  mockGetChallengeById: vi.fn().mockResolvedValue(null),
  mockCreatePrizes: vi.fn().mockResolvedValue([]),
  mockGetChallengeBuzzType: vi.fn().mockResolvedValue('yellow'),
  mockSendChallengeResultsNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/events', () => ({
  eventEngine: { processEngagement: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: vi.fn().mockResolvedValue(false) };
});

// Spy THROUGH to the real record helpers so the assertions can read the real registry series.
vi.mock('~/server/prom/challenge.metrics', async (importOriginal) => {
  const actual = await importOriginal<typeof ChallengeMetrics>();
  return {
    ...actual,
    recordChallengeCompleted: vi.fn(actual.recordChallengeCompleted),
    recordChallengePrizePaidBuzz: vi.fn(actual.recordChallengePrizePaidBuzz),
  };
});

vi.mock('~/server/games/daily-challenge/daily-challenge.utils', async () => {
  const real = await import('~/server/games/daily-challenge/daily-challenge-scoring');
  return {
    SCORE_WEIGHTS: real.SCORE_WEIGHTS,
    calculateWeightedScore: real.calculateWeightedScore,
    challengeToLegacyFormat: vi.fn(),
    deriveChallengeNsfwLevel: vi.fn(() => 1),
    endChallenge: mockEndChallenge,
    getActiveChallenges: mockGetActiveChallenges,
    getChallengeConfig: mockGetChallengeConfig,
    getJudgingConfig: mockGetJudgingConfig,
    getUpcomingSystemChallenge: vi.fn(),
  };
});

vi.mock('~/server/games/daily-challenge/challenge-helpers', () => ({
  challengeClaimStillHeld: mockChallengeClaimStillHeld,
  claimChallengeSettlement: mockClaimChallengeSettlement,
  claimChallengeForCompletion: mockClaimChallengeForCompletion,
  completeChallengeIfClaimHeld: mockCompleteChallengeIfClaimHeld,
  computeDynamicPool: vi.fn(),
  distributePrizes: vi.fn(),
  createChallengeRecord: vi.fn(),
  createChallengeWinners: (args: never) => winnersVia(mockCreateChallengeWinner)(args),
  getChallengeById: mockGetChallengeById,
  getChallengeEntryCount: vi.fn().mockResolvedValue(0),
  getExistingWinnersForRetry: mockGetExistingWinnersForRetry,
  incrementOperationSpent: vi.fn().mockResolvedValue(undefined),
  resolveEventContext: mockResolveEventContext,
  setChallengeActive: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/challenge-rewards', () => ({
  distributeParticipationPrizes: vi.fn().mockResolvedValue([]),
  refundBannedEntrantReviews: vi.fn().mockResolvedValue([]),
  promoteChallengeEntries: vi.fn().mockResolvedValue(0),
}));

vi.mock('~/server/games/daily-challenge/generative-content', () => ({
  estimateBuzzCost: vi.fn().mockReturnValue(0),
  generateArticle: vi.fn(),
  generateCollectionDetails: vi.fn(),
  generateReview: vi.fn(),
  generateWinners: mockGenerateWinners,
}));

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransactionMany: vi.fn().mockResolvedValue(undefined),
  getTransactionByExternalId: vi.fn().mockResolvedValue(null),
}));

vi.mock('~/server/services/commentv3/comment-write.service', () => ({
  writeJudgeComment: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/prize.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PrizeService>()),
  createPrizes: mockCreatePrizes,
}));

vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));

vi.mock('~/server/services/challenge-engagement.service', () => ({
  sendChallengeResultsNotification: mockSendChallengeResultsNotification,
}));

vi.mock('~/server/services/reaction.service', () => ({
  toggleReaction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/games/daily-challenge/challenge-funding', () => ({
  refundUserChallengeFunds: mockRefundUserChallengeFunds,
  buildWinnerPrizes: vi.fn().mockReturnValue([]),
  getChallengeBuzzType: mockGetChallengeBuzzType,
  reportPoolFundingShortfall: vi.fn(),
}));

vi.mock('~/utils/logging', () => ({
  createLogger: vi.fn(() => vi.fn()),
}));

const { pickWinnersForChallenge } = await import('~/server/jobs/daily-challenge-processing');
const { ChallengeSource } = await import('~/shared/utils/prisma/enums');
const { recordChallengeCompleted, recordChallengePrizePaidBuzz, __resetChallengeMetricsForTest } =
  await import('~/server/prom/challenge.metrics');

const COMPLETED_METRIC = 'civitai_app_challenge_completed_total';
const PRIZE_PAID_METRIC = 'civitai_app_challenge_prize_paid_buzz_total';

type Series = { value: number; labels: Record<string, string> };

/**
 * Read a single series off the REAL default registry. Deliberately returns `undefined` when the
 * series is absent rather than defaulting to 0 — a missing emit must be distinguishable from an
 * emit of zero, which is exactly the trap that let an earlier metrics test pass both with and
 * without the fix.
 */
async function seriesFor(
  name: string,
  labels: Record<string, string>
): Promise<Series | undefined> {
  const metric = client.register.getSingleMetric(name) as unknown as {
    get: () => Promise<{ values: Series[] }>;
  };
  const data = await metric.get();
  return data.values.find((v) =>
    Object.entries(labels).every(([key, val]) => v.labels[key] === val)
  );
}

async function allSeries(name: string): Promise<Series[]> {
  const metric = client.register.getSingleMetric(name) as unknown as {
    get: () => Promise<{ values: Series[] }>;
  };
  return (await metric.get()).values;
}

const BASE_CONFIG = {
  challengeType: 'world-morph',
  challengeCollectionId: 1,
  judgedTagId: 11,
  reviewMeTagId: 12,
  userCooldown: '14 day',
  resourceCooldown: '90 day',
  winnerCooldown: '7 day',
  prizes: [],
  entryPrizeRequirement: 10,
  entryPrize: { buzz: 0, points: 0 },
  reviewAmount: { min: 6, max: 12 },
  maxScoredPerUser: 5,
  finalReviewAmount: 10,
  resourceCosmeticId: null,
  articleTagId: 1,
  defaultJudgeId: 1,
  defaultJudge: null,
} as never;

const JUDGING_CONFIG = {
  judgeId: 1,
  userId: 999,
  sourceCollectionId: null,
  prompts: {},
  reviewTemplate: null,
} as never;

// 3 prize places (500/250/100 = 850 configured) — only 2 are awarded below, so the emitted
// prize total must be 750, not the 850 sitting in the prize table.
const currentChallenge = {
  challengeId: 1,
  type: 'daily',
  date: new Date(),
  theme: 'test',
  modelId: 1,
  modelVersionIds: [1],
  collectionId: 100,
  title: 'Test',
  invitation: '',
  coverUrl: '',
  prizes: [
    { buzz: 500, points: 10 },
    { buzz: 250, points: 5 },
    { buzz: 100, points: 2 },
  ],
  entryPrizeRequirement: 10,
  entryPrize: { buzz: 0, points: 0 },
} as never;

// The stamp `claimChallengeForCompletion` writes to metadata.completingClaimedAt for THIS run.
const CLAIM_STAMP = '2026-07-29T12:00:00.000Z';
// The stamp a SECOND run would write after resetStuckCompletingChallenges revoked our claim.
const TAKEOVER_STAMP = '2026-07-29T12:11:00.000Z';

// Stands in for `Challenge.metadata.completingClaimedAt` as the row carries it while this run
// executes; `undefined` is a row with no stamp at all.
let rowClaimStamp: string | undefined = CLAIM_STAMP;
// Stands in for `Challenge.metadata.settlement`, as claimChallengeSettlement records it.
let settlement: 'payout' | 'refund' | undefined;

// Mirrors the SQL predicate shared by both claim-guarded helpers: only a stamp that is present AND
// different proves a takeover, so an absent stamp still lets the run through.
const stampAllows = (claimedAt: string) =>
  rowClaimStamp === undefined || rowClaimStamp === '' || rowClaimStamp === claimedAt;

// Challenge ids this run actually managed to mark Completed — the claim-conditional write only
// lands while the run still owns the challenge, so this stays empty for an evicted run.
const completedChallengeIds: number[] = [];

function challengeRecordWith(
  source: string,
  rowMetadata: Record<string, unknown> = { completingClaimedAt: CLAIM_STAMP }
) {
  return {
    id: 1,
    collectionId: 100,
    source,
    entryFee: 0,
    operationSpent: 0,
    metadata: rowMetadata,
    prizes: [
      { buzz: 500, points: 10 },
      { buzz: 250, points: 5 },
      { buzz: 100, points: 2 },
    ],
  };
}

function mockChallengeJudgeRow(
  source: string | undefined,
  rowMetadata: Record<string, unknown> = { completingClaimedAt: CLAIM_STAMP }
) {
  mockDbReadQueryRaw.mockResolvedValueOnce([
    source === undefined
      ? undefined
      : {
          judgeId: null,
          judgingPrompt: null,
          eventId: null,
          source,
          judgingCategories: null,
          metadata: rowMetadata,
        },
  ]);
}

function mockJudgedEntryRows(rows: Array<{ imageId: number; userId: number; username: string }>) {
  mockDbReadQueryRaw.mockResolvedValueOnce(
    rows.map((row) => ({
      ...row,
      note: JSON.stringify({
        score: { theme: 10, aesthetic: 8, humor: 8, wittiness: 8 },
        summary: `entry by ${row.username}`,
      }),
    }))
  );
}

/**
 * Drive the fresh two-entrant LLM path to a winners completion with 2 of 3 places filled.
 * `rowStamp` is the claim stamp the challenge row carries when it is re-read at step 7 — pass
 * TAKEOVER_STAMP to simulate this run's claim being revoked and re-taken mid-flight.
 */
async function runTwoWinnerCompletion(source: string, rowStamp: string | undefined = CLAIM_STAMP) {
  rowClaimStamp = rowStamp;
  const rowMetadata = rowStamp === undefined ? {} : { completingClaimedAt: rowStamp };
  mockGetChallengeById.mockResolvedValue(challengeRecordWith(source, rowMetadata));
  mockChallengeJudgeRow(source, rowMetadata);
  mockJudgedEntryRows([
    { imageId: 1, userId: 100, username: 'alice' },
    { imageId: 2, userId: 200, username: 'bob' },
  ]);
  mockDbWriteQueryRaw.mockResolvedValueOnce([]);
  mockGenerateWinners.mockResolvedValue({
    process: 'llm',
    outcome: 'llm-picked',
    model: 'test-model',
    usage: {},
    winners: [
      { creator: 'alice', creatorId: 100, reason: 'best' },
      { creator: 'bob', creatorId: 200, reason: 'second' },
    ],
  });

  await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);
}

beforeEach(() => {
  vi.clearAllMocks();
  answerSendableImages(mockDbWriteQueryRaw);
  __resetChallengeMetricsForTest();
  mockDbWriteExecuteRaw.mockResolvedValue(1);
  // clearAllMocks clears calls but NOT implementations — restore explicitly so the
  // rejecting-write test below cannot leak into the tests that follow it.
  mockDbWriteChallengeUpdate.mockResolvedValue(undefined);
  mockGetChallengeConfig.mockResolvedValue(BASE_CONFIG);
  mockGetJudgingConfig.mockResolvedValue(JUDGING_CONFIG);
  mockEndChallenge.mockResolvedValue(undefined);
  mockClaimChallengeForCompletion.mockResolvedValue(CLAIM_STAMP);
  mockGetExistingWinnersForRetry.mockResolvedValue([]);
  mockResolveEventContext.mockResolvedValue(undefined);
  rowClaimStamp = CLAIM_STAMP;
  completedChallengeIds.length = 0;
  // Named so a failure reads "generateWinners" rather than "vi.fn()" — these are the mocks whose
  // call counts carry the claim-guard assertions.
  mockGenerateWinners.mockName('generateWinners');
  mockCreateChallengeWinner.mockName('createChallengeWinner');
  mockCreatePrizes.mockName('createPrizes');
  mockCompleteChallengeIfClaimHeld.mockName('completeChallengeIfClaimHeld');
  mockGetChallengeById.mockName('getChallengeById');
  vi.mocked(recordChallengeCompleted).mockName('recordChallengeCompleted');
  vi.mocked(recordChallengePrizePaidBuzz).mockName('recordChallengePrizePaidBuzz');
  mockChallengeClaimStillHeld.mockImplementation(async (_challengeId: number, claimedAt: string) =>
    stampAllows(claimedAt)
  );
  settlement = undefined;
  mockClaimChallengeSettlement.mockImplementation(
    async ({ claimedAt, kind }: { claimedAt: string; kind: 'payout' | 'refund' }) => {
      if (!stampAllows(claimedAt) || (settlement && settlement !== kind)) return false;
      // As the SQL does: a refund is first recorded only where no winner rows exist.
      const winnerRows =
        mockCreateChallengeWinner.mock.calls.length > 0 ||
        ((await mockGetExistingWinnersForRetry.mock.results[0]?.value) ?? []).length > 0;
      if (kind === 'refund' && !settlement && winnerRows) return false;
      settlement = kind;
      return true;
    }
  );
  mockCompleteChallengeIfClaimHeld.mockImplementation(
    async ({ challengeId, claimedAt }: { challengeId: number; claimedAt: string }) => {
      const held = stampAllows(claimedAt);
      if (held) completedChallengeIds.push(challengeId);
      return held;
    }
  );
  mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 0 });
  mockDbWriteChallengeFindUnique.mockResolvedValue({ prizePool: 0, prizeDistribution: null });
  // Resolve to the PERSISTED row (fresh insert), the real return shape — see
  // persisted-winner.fixture for why resolving `1` silently neutered the reconcile.
  mockCreateChallengeWinner.mockImplementation(
    async (input: { place: number; buzzAwarded: number; pointsAwarded?: number }) =>
      freshPersistedWinner(input)
  );
  mockGetChallengeById.mockResolvedValue(null);
  mockGetChallengeBuzzType.mockResolvedValue('yellow');
});

describe('pickWinnersForChallenge — zero-entries completion telemetry', () => {
  it('emits challenge_completed_total exactly once with the challenge source', async () => {
    mockChallengeJudgeRow(ChallengeSource.User);
    // userBestEntries returns no rows -> getJudgedEntries short-circuits to [].
    mockDbReadQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    // The completion actually happened...
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledWith({
      challengeId: 1,
      claimedAt: CLAIM_STAMP,
    });
    // ...and it was counted, once, with the right source.
    expect(recordChallengeCompleted).toHaveBeenCalledTimes(1);
    expect(recordChallengeCompleted).toHaveBeenCalledWith({ source: ChallengeSource.User });

    const series = await seriesFor(COMPLETED_METRIC, { source: 'User' });
    expect(series).toBeDefined();
    expect(series?.value).toBe(1);
  });

  it('does not emit a prize payout for a zero-winner completion', async () => {
    mockChallengeJudgeRow(ChallengeSource.User);
    mockDbReadQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(recordChallengePrizePaidBuzz).not.toHaveBeenCalled();
    expect(await allSeries(PRIZE_PAID_METRIC)).toHaveLength(0);
  });
});

describe('pickWinnersForChallenge — winners completion telemetry', () => {
  it('emits challenge_completed_total once for a winners completion', async () => {
    await runTwoWinnerCompletion(ChallengeSource.System);

    expect(mockCreateChallengeWinner).toHaveBeenCalledTimes(2);
    expect(recordChallengeCompleted).toHaveBeenCalledTimes(1);
    expect(recordChallengeCompleted).toHaveBeenCalledWith({ source: ChallengeSource.System });

    const series = await seriesFor(COMPLETED_METRIC, { source: 'System' });
    expect(series).toBeDefined();
    expect(series?.value).toBe(1);
  });

  it('emits the prize buzz ACTUALLY awarded to winners, not the configured prize table', async () => {
    await runTwoWinnerCompletion(ChallengeSource.System);

    // 2 of 3 places filled: 500 + 250. The prize table totals 850 — reporting that would
    // overstate payouts on every partial-winner completion.
    expect(recordChallengePrizePaidBuzz).toHaveBeenCalledTimes(1);
    expect(recordChallengePrizePaidBuzz).toHaveBeenCalledWith({
      source: ChallengeSource.System,
      buzzType: 'yellow',
      amount: 750,
    });

    const series = await seriesFor(PRIZE_PAID_METRIC, { source: 'System', buzzType: 'yellow' });
    expect(series).toBeDefined();
    expect(series?.value).toBe(750);
  });

  it('reports the buzz total from the retry path (existing winners) as recorded on ChallengeWinner', async () => {
    mockGetChallengeById.mockResolvedValue(challengeRecordWith(ChallengeSource.User));
    mockGetChallengeBuzzType.mockResolvedValue('green');
    mockGetExistingWinnersForRetry.mockResolvedValue([
      { userId: 100, imageId: 1, place: 1, buzzAwarded: 400, reason: 'best' },
      { userId: 200, imageId: 2, place: 2, buzzAwarded: 200, reason: 'second' },
    ]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    // Retry reuses stored winners; no fresh judging, no fresh ChallengeWinner rows.
    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(recordChallengeCompleted).toHaveBeenCalledTimes(1);
    expect(recordChallengePrizePaidBuzz).toHaveBeenCalledWith({
      source: ChallengeSource.User,
      buzzType: 'green',
      amount: 600,
    });

    const series = await seriesFor(PRIZE_PAID_METRIC, { source: 'User', buzzType: 'green' });
    expect(series).toBeDefined();
    expect(series?.value).toBe(600);
  });
});

describe('pickWinnersForChallenge — emit placement is retry-safe', () => {
  it('emits nothing when the atomic completion claim is lost (challenge not Active)', async () => {
    mockClaimChallengeForCompletion.mockResolvedValue(null);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(recordChallengeCompleted).not.toHaveBeenCalled();
    expect(recordChallengePrizePaidBuzz).not.toHaveBeenCalled();
    expect(await allSeries(COMPLETED_METRIC)).toHaveLength(0);
    expect(await allSeries(PRIZE_PAID_METRIC)).toHaveLength(0);
  });

  it('emits only AFTER the Completed status write, never at the payout call', async () => {
    await runTwoWinnerCompletion(ChallengeSource.System);

    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledTimes(1);
    const completedWriteOrder = mockCompleteChallengeIfClaimHeld.mock.invocationCallOrder[0];
    const payoutOrder = mockCreatePrizes.mock.invocationCallOrder[0];
    const completedEmitOrder = vi.mocked(recordChallengeCompleted).mock.invocationCallOrder[0];
    const prizeEmitOrder = vi.mocked(recordChallengePrizePaidBuzz).mock.invocationCallOrder[0];

    // The payout happens first, but the emits must not ride along with it: a crash between the
    // payout and the Completed write leaves the challenge to be reset Active and retried, and the
    // retry re-issues the (idempotent) payout. Counting at the payout would double-count Buzz that
    // was only ever paid once; counting after the Completed write happens once per challenge.
    expect(payoutOrder).toBeLessThan(completedWriteOrder);
    expect(completedEmitOrder).toBeGreaterThan(completedWriteOrder);
    expect(prizeEmitOrder).toBeGreaterThan(completedWriteOrder);
  });

  it('does not emit when the Completed status write throws', async () => {
    mockCompleteChallengeIfClaimHeld.mockRejectedValue(new Error('db down'));

    await expect(runTwoWinnerCompletion(ChallengeSource.System)).rejects.toThrow('db down');

    expect(recordChallengeCompleted).not.toHaveBeenCalled();
    expect(recordChallengePrizePaidBuzz).not.toHaveBeenCalled();
  });
});

// The ENTRY guard (claim never acquired) is covered above. This block covers the case that guard
// cannot reach: the claim WAS acquired, then revoked mid-flight by resetStuckCompletingChallenges
// (purely time-based — no liveness check, no ownership token) and re-taken by a second run, while
// this run keeps executing. Production close-time judging can outlast the 10-minute revocation, so
// an evicted run reaching these lines is a normal outcome, not a freak one: on a 45-entry challenge
// it produced two podiums, ~2x the comparison rows and ~2x the Buzz, with first and second place
// decided by whichever run wrote last (#3822).
//
// A run in that state must not decide the outcome: the Completed write carries the claim as a
// predicate, so it simply does not land, and the emits — which follow the write's own result —
// stay with the run that owns the challenge.
describe('pickWinnersForChallenge — claim REVOKED mid-flight', () => {
  it('winners path: does NOT write Completed and does NOT emit', async () => {
    // The takeover lands DURING judging — after the pre-judging guard has already let this run
    // through — which is the only way to reach the final write having lost the claim.
    mockGetChallengeById.mockResolvedValue(challengeRecordWith(ChallengeSource.System));
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    mockGenerateWinners.mockImplementation(async () => {
      rowClaimStamp = TAKEOVER_STAMP;
      return {
        process: 'llm',
        outcome: 'llm-picked',
        model: 'test-model',
        usage: {},
        winners: [
          { creator: 'alice', creatorId: 100, reason: 'best' },
          { creator: 'bob', creatorId: 200, reason: 'second' },
        ],
      };
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    // Neither counter moved, so the takeover run's own emits are the only ones.
    expect(recordChallengeCompleted).not.toHaveBeenCalled();
    expect(recordChallengePrizePaidBuzz).not.toHaveBeenCalled();
    expect(await allSeries(COMPLETED_METRIC)).toHaveLength(0);
    expect(await allSeries(PRIZE_PAID_METRIC)).toHaveLength(0);

    // ...because it re-checked its claim before the winner rows and stopped there: no rows a
    // replacing run's refund would then list, no settlement, no payout, no Completed write.
    expect(completedChallengeIds).toEqual([]);
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockClaimChallengeSettlement).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
  });

  it('winners path: an evicted run stops before spending on judging', async () => {
    // Takeover observed at the pre-judging re-check: the run must not buy a second podium, create a
    // second set of winner rows, or pay a second time.
    rowClaimStamp = TAKEOVER_STAMP;
    mockGetChallengeById.mockResolvedValue(challengeRecordWith(ChallengeSource.System));
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
    expect(recordChallengeCompleted).not.toHaveBeenCalled();
  });

  it('zero-entries path: does NOT mark Completed and does NOT emit', async () => {
    rowClaimStamp = TAKEOVER_STAMP;
    mockChallengeJudgeRow(ChallengeSource.User, { completingClaimedAt: TAKEOVER_STAMP });
    mockDbReadQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(recordChallengeCompleted).not.toHaveBeenCalled();
    expect(await allSeries(COMPLETED_METRIC)).toHaveLength(0);
    expect(completedChallengeIds).toEqual([]);
    // The run returned at the rejected write, so nothing downstream of it ran either.
    expect(mockGetChallengeById).not.toHaveBeenCalled();
  });

  it('fails OPEN when the row carries no claim stamp at all (an unstamped row is not a takeover)', async () => {
    // A missing stamp reads the same whether nothing claimed the row or our own claim write is not
    // visible yet, so neither guard may fire on it — the run judges, completes and emits as normal.
    await runTwoWinnerCompletion(ChallengeSource.System, undefined);

    // The judge's pick, then the published recap about the final placements.
    expect(mockGenerateWinners).toHaveBeenCalledTimes(2);
    expect(recordChallengeCompleted).toHaveBeenCalledTimes(1);
    const series = await seriesFor(COMPLETED_METRIC, { source: 'System' });
    expect(series).toBeDefined();
    expect(series?.value).toBe(1);
  });
});

describe('pickWinnersForChallenge — labels stay enum-bound', () => {
  it('routes an unrecognized source through normSource to "unknown"', async () => {
    mockGetChallengeById.mockResolvedValue(challengeRecordWith('Sneaky<script>'));
    mockChallengeJudgeRow('Sneaky<script>');
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    mockGenerateWinners.mockResolvedValue({
      process: 'llm',
      outcome: 'llm-picked',
      model: 'test-model',
      usage: {},
      winners: [
        { creator: 'alice', creatorId: 100, reason: 'best' },
        { creator: 'bob', creatorId: 200, reason: 'second' },
      ],
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    for (const name of [COMPLETED_METRIC, PRIZE_PAID_METRIC]) {
      const values = await allSeries(name);
      expect(values).toHaveLength(1);
      expect(values[0].labels.source).toBe('unknown');
    }
  });
});

const { CloseRefusedError } = await import(
  '~/server/games/daily-challenge/challenge-sendable-field'
);
const { legacyAbsoluteEngine } = await import(
  '~/server/games/daily-challenge/challenge-engine-legacy'
);

describe('pickWinnersForChallenge — a close that keeps refusing', () => {
  const HOUR = 60 * 60 * 1000;
  /** One completion attempt whose close is refused; the counter write answers `refusals`. */
  async function refusedClose(
    refusals: number,
    endedAgoMs: number,
    rank: () => Promise<never> = async () => {
      throw new CloseRefusedError('pairwise close refused', 2);
    }
  ) {
    vi.spyOn(legacyAbsoluteEngine, 'rankField').mockImplementationOnce(rank);
    mockGetChallengeById.mockResolvedValue(challengeRecordWith('User'));
    mockChallengeJudgeRow('User');
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    mockDbWriteQueryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
      (strings as unknown as string[]).join('').includes('closeRefusals')
        ? [{ refusals, endsAt: new Date(Date.now() - endedAgoMs) }]
        : []) as never);
    return pickWinnersForChallenge(currentChallenge, BASE_CONFIG);
  }

  it('still refuses, refunding and completing nothing, before the cap', async () => {
    await expect(refusedClose(23, HOUR)).rejects.toThrow(/close refused/);
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
    expect(mockGenerateWinners).not.toHaveBeenCalled();
  });

  it('refunds and completes with no winners at the cap', async () => {
    await refusedClose(24, HOUR);
    // `currentChallenge` is challenge 1.
    expect(mockRefundUserChallengeFunds.mock.calls as unknown[][]).toEqual([[1]]);
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledTimes(1);
    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
  });

  // A capped close stays refunded: a later run, even one whose field would now rank, never pays.
  it('goes straight to the no-winners path once the cap is recorded', async () => {
    const rankField = vi.spyOn(legacyAbsoluteEngine, 'rankField');
    mockGetChallengeById.mockResolvedValue(challengeRecordWith('User'));
    mockChallengeJudgeRow('User', { completingClaimedAt: CLAIM_STAMP, closeRefusals: 24 });
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(rankField).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).toHaveBeenCalledTimes(1);
    expect(mockGenerateWinners).not.toHaveBeenCalled();
  });

  it('refunds nothing when its claim was taken over before the refund', async () => {
    // Held at the pre-judging check, lost while the field was being ranked.
    await refusedClose(24, HOUR, async () => {
      rowClaimStamp = TAKEOVER_STAMP;
      throw new CloseRefusedError('pairwise close refused', 2);
    });
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
  });

  it('does nothing on a rerun once another run holds or finished the close', async () => {
    mockClaimChallengeForCompletion.mockResolvedValue(null);
    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
  });
});

describe('pickWinnersForChallenge — a challenge is settled once', () => {
  const HOUR = 60 * 60 * 1000;
  const field = (rowMetadata?: Record<string, unknown>) => {
    mockGetChallengeById.mockResolvedValue(challengeRecordWith('User'));
    mockChallengeJudgeRow('User', rowMetadata);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    answerSendableImages(mockDbWriteQueryRaw, {
      otherwise: async (strings) =>
        (strings as string[]).join('').includes('closeRefusals')
          ? [{ refusals: 24, endsAt: new Date(Date.now() - HOUR) }]
          : [],
    });
    mockGenerateWinners.mockResolvedValue({
      process: 'llm',
      outcome: 'llm-picked',
      model: 'test-model',
      usage: {},
      winners: [
        { creator: 'alice', creatorId: 100, reason: 'best' },
        { creator: 'bob', creatorId: 200, reason: 'second' },
      ],
    });
  };
  const nothingSettled = () => {
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
  };

  it('pays nothing from a slow ranking run that lost its claim to a refund', async () => {
    field();
    // While this run ranks, its claim is re-taken and the new run refunds at the cap.
    vi.spyOn(legacyAbsoluteEngine, 'rankField').mockImplementationOnce(async (_ctx, entries) => {
      rowClaimStamp = TAKEOVER_STAMP;
      settlement = 'refund';
      return entries;
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
    expect(settlement).toBe('refund');
  });

  it('refunds nothing at the cap once another run recorded a payout', async () => {
    field();
    settlement = 'payout';
    vi.spyOn(legacyAbsoluteEngine, 'rankField').mockRejectedValueOnce(
      new CloseRefusedError('pairwise close refused', 2)
    );

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    nothingSettled();
  });

  it('finishes a recorded refund instead of paying, when its field now ranks', async () => {
    field({ completingClaimedAt: CLAIM_STAMP, settlement: 'refund' });
    settlement = 'refund';

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).toHaveBeenCalledTimes(1);
    expect(completedChallengeIds).toEqual([1]);
  });

  it('finishes the refund, paying no winners, when winner rows outlived a recorded refund', async () => {
    field();
    settlement = 'refund';
    mockGetExistingWinnersForRetry.mockResolvedValue([
      { userId: 100, imageId: 1, place: 1, buzzAwarded: 100, reason: 'best' },
    ]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).toHaveBeenCalledTimes(1);
    expect(completedChallengeIds).toEqual([1]);
    expect(recordChallengeCompleted).toHaveBeenCalledTimes(1);
  });

  it('pays the winner rows a crashed run left, never refunding them', async () => {
    field();
    mockGetExistingWinnersForRetry.mockResolvedValue([
      { userId: 100, imageId: 1, place: 1, buzzAwarded: 100, reason: 'best' },
    ]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(settlement).toBe('payout');
    expect(mockCreatePrizes).toHaveBeenCalledTimes(1);
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
  });

  it('records the payout after its winner rows and before paying', async () => {
    field();

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(settlement).toBe('payout');
    expect(mockCreatePrizes).toHaveBeenCalledTimes(1);
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    const claimed = mockClaimChallengeSettlement.mock.invocationCallOrder[0];
    expect(mockCreateChallengeWinner.mock.invocationCallOrder.at(-1)!).toBeLessThan(claimed);
    expect(claimed).toBeLessThan(mockCreatePrizes.mock.invocationCallOrder[0]);
  });
});
