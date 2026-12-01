import { describe, it, expect, vi, beforeEach } from 'vitest';
import { answerSendableImages } from '~/__tests__/mocks/sendable-images';
import { winnersVia } from '~/server/games/daily-challenge/__tests__/persisted-winner.fixture';
import type * as PrizeService from '~/server/services/prize.service';
// Namespace type-imports (erased at compile time, so they are safe above the hoisted vi.mock calls)
// — the repo forbids inline `typeof import(...)` annotations.
import type * as FliptClient from '~/server/flipt/client';
import type * as ChallengeFunding from '~/server/games/daily-challenge/challenge-funding';
import type * as EngineRegistry from '~/server/games/daily-challenge/challenge-engine-registry';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbWrite = dbMock.dbWrite;
dbMock.dbWrite.$executeRaw.mockResolvedValue(1);
dbMock.dbWrite.challenge.update.mockResolvedValue(undefined);
dbMock.dbWrite.challenge.findUnique.mockResolvedValue({ prizePool: 0, prizeDistribution: null });

// The MODERATOR completion path — `endChallengeAndPickWinners`, reached from the tRPC router when a
// mod ends a challenge by hand. It has its own `createChallengeWinner` +
// `reconcileWinnerToPersisted` loop, separate from the scheduled job's, and until this file existed
// nothing covered it: every suite that touched it doubled `createChallengeWinner` as `1`, which is
// truthy but has no `.created` / `.place`, so the reconcile degraded to a no-op and the call could
// be deleted with the whole suite still green.
//
// Winner-prize payouts are deduped ONLY by their externalTransactionId, which embeds the PLACE
// (`challenge-winner-prize-{challengeId}-{userId}-place-{place}`). `createPrizes` dedupes
// on that key and nothing else, so these tests assert on the real transaction ids handed to the ledger and
// deliberately leave the real (pure) `buildWinnerPrizes` unmocked.
//
// Mocking mirrors challenge-judging-categories-gate.service.test.ts, which is the leanest existing
// harness that drives this function down its LLM re-pick branch.

const {
  mockGetJudgedEntries,
  mockGenerateWinners,
  mockGetChallengeById,
  mockCreateChallengeWinner,
  mockCreateChallengeWinners,
  mockCreatePrizes,
  mockCreateBuzzTransactionMany,
  mockGetExistingWinnersForRetry,
  mockWithRetries,
  mockBuildWinnerPrizes,
  mockResolveJudgingEngine,
  mockRankField,
  mockSelectWinners,
  mockClaimChallengeSettlement,
  mockCompleteChallengeIfClaimHeld,
  mockReleaseCompletionClaim,
} = vi.hoisted(() => ({
  mockClaimChallengeSettlement: vi.fn(),
  mockCompleteChallengeIfClaimHeld: vi.fn(),
  mockGetJudgedEntries: vi.fn(),
  mockGenerateWinners: vi.fn(),
  mockGetChallengeById: vi.fn(),
  mockCreateChallengeWinner: vi.fn(),
  mockCreateChallengeWinners: vi.fn(),
  mockCreatePrizes: vi.fn().mockResolvedValue([]),
  mockCreateBuzzTransactionMany: vi.fn().mockResolvedValue(undefined),
  mockGetExistingWinnersForRetry: vi.fn().mockResolvedValue([]),
  // Real `withRetries` re-invokes its closure up to 4 times on a flaky payout; doubled so a test can
  // drive that deterministically.
  mockWithRetries: vi.fn(),
  // A SPY that delegates to the real (pure) builder — the transaction ids stay genuine, but the
  // number of times the payout is BUILT becomes observable.
  mockBuildWinnerPrizes: vi.fn(),
  mockResolveJudgingEngine: vi.fn(),
  mockRankField: vi.fn(),
  mockSelectWinners: vi.fn(),
  mockReleaseCompletionClaim: vi.fn().mockResolvedValue(true),
}));

vi.mock('~/server/events', () => ({
  eventEngine: { processEngagement: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: vi.fn().mockResolvedValue(false) };
});

vi.mock('~/server/games/daily-challenge/daily-challenge.utils', () => ({
  getChallengeConfig: vi.fn().mockResolvedValue({
    defaultJudgeId: 1,
    defaultJudge: null,
    judgedTagId: 1,
    reviewMeTagId: 2,
    winnerCooldown: '7 day',
    finalReviewAmount: 10,
    maxScoredPerUser: 5,
    reviewAmount: { min: 6, max: 12 },
  }),
  setChallengeConfig: vi.fn(),
  deriveChallengeNsfwLevel: vi.fn(() => 1),
  getJudgingConfig: vi.fn().mockResolvedValue({
    judgeId: 1,
    userId: 999,
    sourceCollectionId: null,
    prompts: {},
    reviewTemplate: null,
  }),
  endChallenge: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/games/daily-challenge/challenge-helpers', () => ({
  claimChallengeSettlement: mockClaimChallengeSettlement,
  completeChallengeIfClaimHeld: mockCompleteChallengeIfClaimHeld,
  claimChallengeForCompletion: vi.fn().mockResolvedValue(true),
  challengeClaimStillHeld: vi.fn().mockResolvedValue(true),
  closeChallengeCollection: vi.fn().mockResolvedValue(undefined),
  createChallengeWinners: mockCreateChallengeWinners,
  getChallengeById: mockGetChallengeById,
  getChallengeWinners: vi.fn().mockResolvedValue([]),
  getExistingWinnersForRetry: mockGetExistingWinnersForRetry,
  readCompletionAttempt: vi.fn().mockResolvedValue(1),
  releaseCompletionClaim: mockReleaseCompletionClaim,
  COMPLETION_LIVENESS_MS: 40 * 60 * 1000,
  incrementOperationSpent: vi.fn().mockResolvedValue(undefined),
  resolveEventContext: vi.fn().mockResolvedValue(undefined),
  updateChallengeStatus: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/games/daily-challenge/generative-content', () => ({
  estimateBuzzCost: vi.fn().mockReturnValue(0),
  generateArticle: vi.fn(),
  generateReview: vi.fn(),
  generateThemeElements: vi.fn(),
  generateWinners: mockGenerateWinners,
}));

vi.mock('~/server/jobs/daily-challenge-processing', () => ({
  getCoverOfModel: vi.fn(),
  getJudgedEntries: mockGetJudgedEntries,
}));

// `buildWinnerPrizes` is deliberately left REAL (it is pure) so the assertions below run
// against the genuine externalTransactionId strings — the actual money keys.
vi.mock('~/server/games/daily-challenge/challenge-funding', async (importOriginal) => {
  const actual = await importOriginal<typeof ChallengeFunding>();
  mockBuildWinnerPrizes.mockImplementation(actual.buildWinnerPrizes);
  return {
    ...actual,
    buildWinnerPrizes: mockBuildWinnerPrizes,
    chargeInitialPrize: vi.fn(),
    refundUserChallengeFunds: vi.fn().mockResolvedValue({ refundedEntries: 0 }),
    reportPoolFundingShortfall: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  createBuzzTransactionMany: mockCreateBuzzTransactionMany,
  getTransactionByExternalId: vi.fn().mockResolvedValue(null),
  refundMultiAccountTransaction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/notification.service', () => ({
  createNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/challenge-engagement.service', () => ({
  sendChallengeResultsNotification: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/prize.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PrizeService>()),
  createPrizes: mockCreatePrizes,
}));

vi.mock('~/server/services/commentv3/comment-write.service', () => ({
  writeJudgeComment: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/reaction.service', () => ({
  toggleReaction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/services/image.service', () => ({
  createImage: vi.fn(),
  enqueueImageIngestion: vi.fn(),
  imagesForModelVersionsCache: { bust: vi.fn() },
}));

vi.mock('~/server/services/user.service', () => ({
  amIBlockedByUser: vi.fn().mockResolvedValue(false),
  getCosmeticsForUsers: vi.fn(() => ({})),
  getProfilePicturesForUsers: vi.fn(() => ({})),
}));

vi.mock('~/server/services/challenge-eligibility.service', () => ({
  assertCanCreateUserChallenge: vi.fn(),
  assertUserAccountInGoodStanding: vi.fn(),
}));

vi.mock('~/server/integrations/moderation', () => ({ extModeration: {} }));

vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
}));

vi.mock('~/utils/errorHandling', () => ({
  withRetries: mockWithRetries,
}));

vi.mock('~/utils/logging', () => ({ createLogger: vi.fn(() => vi.fn()) }));

// Only `resolveJudgingEngine` is doubled; `buildJudgingEngineContext` and `recapField` stay real so
// the rubric and the recap slice are the ones production computes.
vi.mock('~/server/games/daily-challenge/challenge-engine-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof EngineRegistry>()),
  resolveJudgingEngine: mockResolveJudgingEngine,
}));

const { endChallengeAndPickWinners } = await import('~/server/services/challenge.service');
const { ChallengeSource, ChallengeStatus } = await import('~/shared/utils/prisma/enums');
const { __resetChallengeMetricsForTest } = await import('~/server/prom/challenge.metrics');
const client = (await import('prom-client')).default;

const DUPLICATE_PICK_METRIC = 'civitai_app_challenge_winner_duplicate_pick_total';

/**
 * Read one series off the REAL prom registry. Returns `undefined` for an absent series rather than
 * defaulting to 0, so "never emitted" can never be mistaken for "emitted zero".
 */
async function counterValue(
  name: string,
  labels: Record<string, string>
): Promise<number | undefined> {
  const metric = client.register.getSingleMetric(name) as unknown as {
    get: () => Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }>;
  } | null;
  if (!metric) return undefined;
  const data = await metric.get();
  return data.values.find((v) =>
    Object.entries(labels).every(([key, val]) => v.labels[key] === val)
  )?.value;
}

const CHALLENGE_ID = 42;

const challengeRow = {
  id: CHALLENGE_ID,
  title: 'Mod Ended Challenge',
  status: ChallengeStatus.Active,
  // A moderator ending early: the deadline is still ahead.
  endsAt: new Date('2999-01-01T00:00:00Z'),
  collectionId: 100,
  source: ChallengeSource.System,
  buzzType: 'yellow',
  theme: 'test',
  prizes: [
    { buzz: 500, points: 10 },
    { buzz: 250, points: 5 },
    { buzz: 100, points: 2 },
  ],
  // Left null so the entry-participation prize block is skipped — it is a different payout with its
  // own transaction ids and would only add noise to the winner-prize assertions here.
  entryPrize: null,
  entryPrizeRequirement: 10,
  prizePool: 0,
  prizeDistribution: null,
  operationSpent: 0,
  operationBudget: 0,
  entryFee: 0,
  judgeId: null,
  judgingPrompt: null,
  judgingCategories: null,
  eventId: null,
  createdById: 999,
  modelVersionIds: [],
  metadata: null,
};

const JUDGED_ENTRIES = [
  { imageId: 1, userId: 100, username: 'alice', summary: 'a', score: 10 },
  { imageId: 2, userId: 200, username: 'bob', summary: 'b', score: 9 },
  { imageId: 3, userId: 300, username: 'carol', summary: 'c', score: 8 },
];

function llmWinners(winners: Array<{ creatorId: number; creator: string }>) {
  mockGenerateWinners.mockResolvedValue({
    process: 'llm',
    outcome: 'llm-picked',
    model: 'test-model',
    usage: {},
    winners: winners.map((w) => ({ ...w, reason: `because ${w.creator}` })),
  });
}

/** See challenge-winner-payout-dedupe.test.ts — a double that enforces (challengeId, userId). */
function stubUniqueWinnerTable() {
  const stored = new Map<number, { id: number; place: number; buzzAwarded: number }>();
  mockCreateChallengeWinner.mockImplementation(
    async ({
      userId,
      place,
      buzzAwarded,
    }: {
      userId: number;
      place: number;
      buzzAwarded: number;
    }) => {
      const existing = stored.get(userId);
      if (existing) return { ...existing, pointsAwarded: 0, created: false };
      const row = { id: stored.size + 1, place, buzzAwarded };
      stored.set(userId, row);
      return { ...row, pointsAwarded: 0, created: true };
    }
  );
}

/** The externalTransactionIds actually submitted to the buzz ledger, in submission order. */
function paidExternalIds(): string[] {
  expect(mockCreatePrizes).toHaveBeenCalledTimes(1);
  const [transactions] = mockCreatePrizes.mock.calls[0];
  return (transactions as Array<{ externalTransactionId: string }>).map(
    (t) => t.externalTransactionId
  );
}

/** externalTransactionId -> amount, so a reconciled place can be checked to pay its recorded prize. */
function paidAmountsById(): Record<string, number> {
  const [transactions] = mockCreatePrizes.mock.calls[0];
  return Object.fromEntries(
    (transactions as Array<{ externalTransactionId: string; amount: number }>).map((t) => [
      t.externalTransactionId,
      t.amount,
    ])
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetChallengeMetricsForTest();
  mockCreateChallengeWinners.mockImplementation(winnersVia(mockCreateChallengeWinner));
  answerSendableImages(mockDbWrite.$queryRaw);
  mockDbWrite.$executeRaw.mockResolvedValue(1);
  mockDbWrite.challenge.update.mockResolvedValue(undefined);
  mockDbWrite.challenge.findUnique.mockResolvedValue({ prizePool: 0, prizeDistribution: null });
  mockGetChallengeById.mockResolvedValue(challengeRow);
  mockGetExistingWinnersForRetry.mockResolvedValue([]);
  // Legacy identity by default, so every pre-existing test in this file keeps the behaviour it
  // was written against.
  mockRankField.mockImplementation(async (_ctx: unknown, field: unknown[]) => field);
  mockSelectWinners.mockResolvedValue(null);
  mockResolveJudgingEngine.mockResolvedValue({
    key: 'legacy-absolute',
    ranksFullField: false,
    shortlistSize: 0,
    recordEntry: vi.fn(),
    rankField: mockRankField,
    selectWinners: mockSelectWinners,
  });
  mockGetJudgedEntries.mockResolvedValue(JUDGED_ENTRIES);
  mockCreatePrizes.mockResolvedValue([]);
  mockClaimChallengeSettlement.mockResolvedValue(true);
  mockCompleteChallengeIfClaimHeld.mockResolvedValue(true);
  // Default: the happy path, one invocation — same as real `withRetries` when nothing throws.
  mockWithRetries.mockImplementation((fn: (remaining: number) => unknown) => fn(3));
  stubUniqueWinnerTable();
});

describe('endChallengeAndPickWinners — payout keys on the PERSISTED placement', () => {
  it('a permuted re-pick over existing records pays the recorded places, not the new ones', async () => {
    // Users 100 and 200 are already recorded — and already PAID — at places 1 and 2. This run's
    // `getExistingWinnersForRetry` came back empty (rows written by a concurrent run after this
    // run's read), so it goes down the fresh LLM re-pick path and picks the same two users with
    // their places SWAPPED.
    llmWinners([
      { creatorId: 200, creator: 'bob' },
      { creatorId: 100, creator: 'alice' },
    ]);
    mockCreateChallengeWinner.mockImplementation(async ({ userId }: { userId: number }) =>
      userId === 200
        ? { id: 2, place: 2, buzzAwarded: 250, pointsAwarded: 5, created: false }
        : { id: 1, place: 1, buzzAwarded: 500, pointsAwarded: 10, created: false }
    );

    await endChallengeAndPickWinners(CHALLENGE_ID);

    // `...-200-place-1` / `...-100-place-2` would be fresh, never-seen ids the ledger's idempotency
    // index cannot dedupe — a second prize for two users who were already paid.
    expect(paidExternalIds().sort()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-1`,
      `challenge-winner-prize-${CHALLENGE_ID}-200-place-2`,
    ]);
    expect(paidAmountsById()).toEqual({
      [`challenge-winner-prize-${CHALLENGE_ID}-100-place-1`]: 500,
      [`challenge-winner-prize-${CHALLENGE_ID}-200-place-2`]: 250,
    });
  });

  it('a single winner re-picked at a different place pays the recorded place only', async () => {
    llmWinners([{ creatorId: 100, creator: 'alice' }]); // picked place 1
    // ...but alice is already recorded (and paid) at place 3.
    mockCreateChallengeWinner.mockResolvedValue({
      id: 7,
      place: 3,
      buzzAwarded: 100,
      pointsAwarded: 2,
      created: false,
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(paidExternalIds()).toEqual([`challenge-winner-prize-${CHALLENGE_ID}-100-place-3`]);
    expect(paidAmountsById()).toEqual({
      [`challenge-winner-prize-${CHALLENGE_ID}-100-place-3`]: 100,
    });
  });

  it('fresh winners (no conflict) pay the freshly-picked places — happy path unchanged', async () => {
    llmWinners([
      { creatorId: 200, creator: 'bob' },
      { creatorId: 100, creator: 'alice' },
    ]);

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(paidExternalIds()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-200-place-1`,
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-2`,
    ]);
    expect(paidAmountsById()).toEqual({
      [`challenge-winner-prize-${CHALLENGE_ID}-200-place-1`]: 500,
      [`challenge-winner-prize-${CHALLENGE_ID}-100-place-2`]: 250,
    });
  });
});

describe('endChallengeAndPickWinners — a podium another run already wrote (#3842)', () => {
  it.each([
    ['claim-lost', /already being completed by another process/],
    ['winners-exist', /already recorded winners/],
  ] as const)(
    'refuses with CONFLICT and pays nothing when the write reports %s',
    async (reason, message) => {
      llmWinners([
        { creatorId: 100, creator: 'alice' },
        { creatorId: 200, creator: 'bob' },
      ]);
      mockCreateChallengeWinners.mockResolvedValueOnce({ written: false, reason });

      await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringMatching(message),
      });
      expect(mockCreatePrizes).not.toHaveBeenCalled();
      expect(mockCreateBuzzTransactionMany).not.toHaveBeenCalled();
    }
  );
});

describe('endChallengeAndPickWinners — one creator named twice is paid once', () => {
  it('pays the duplicated creator exactly once, at their better place, with no repeated id', async () => {
    // `generateWinners` returns raw LLM JSON; "Select exactly 3 different winners" is prompt text
    // with no code-level enforcement, and the mapping loop resolves each winner with a `find()` by
    // creatorId — so one creator in two slots yields two entries holding two places.
    llmWinners([
      { creatorId: 100, creator: 'alice' },
      { creatorId: 100, creator: 'alice' },
      { creatorId: 200, creator: 'bob' },
    ]);

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const ids = paidExternalIds();
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-1`,
      `challenge-winner-prize-${CHALLENGE_ID}-200-place-3`,
    ]);
    // alice keeps place 1 (500), not the dropped place 2 (250).
    expect(paidAmountsById()).toEqual({
      [`challenge-winner-prize-${CHALLENGE_ID}-100-place-1`]: 500,
      [`challenge-winner-prize-${CHALLENGE_ID}-200-place-3`]: 100,
    });
    // Dropped BEFORE the create loop, so the duplicate never conflicts against the row its own twin
    // just inserted — a conflict that would otherwise fire the place-divergence signal for
    // something that is not a re-pick at all.
    expect(mockCreateChallengeWinner).toHaveBeenCalledTimes(2);
    // The anomaly must be visible on the mod path too. Without this the emit could be deleted with
    // the suite still green — and this is the human-triggered path, so its signal is the one most
    // likely to be wanted and, until now, the only one unprotected.
    expect(await counterValue(DUPLICATE_PICK_METRIC, { source: ChallengeSource.System })).toBe(1);
  });

  // `origin` was asserted nowhere on either path, so its two values were interchangeable and the
  // label could be flipped with the whole suite still green. Mislabelling a caller emit as
  // `chokepoint` produces exactly the operator misreading the label was introduced to prevent: the
  // choke point's own drop means "a caller reached the money path with duplicates and did NOT report
  // it" — real prize money silently unpaid — so an operator would open an incident for a payout
  // failure that never happened, on the human-triggered path where someone is already watching.
  it('tags the drop as origin=caller — this path reported it, the choke point did not catch it', async () => {
    llmWinners([
      { creatorId: 100, creator: 'alice' },
      { creatorId: 100, creator: 'alice' },
      { creatorId: 200, creator: 'bob' },
    ]);

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(
      await counterValue(DUPLICATE_PICK_METRIC, {
        source: ChallengeSource.System,
        origin: 'caller',
      })
    ).toBe(1);
    // The duplicate was dropped before the builder saw it, so the choke point's guard is a genuine
    // no-op here and must leave no series behind.
    expect(await counterValue(DUPLICATE_PICK_METRIC, { origin: 'chokepoint' })).toBeUndefined();
  });

  it('leaves a clean pick alone — the guard does not over-trigger', async () => {
    llmWinners([
      { creatorId: 100, creator: 'alice' },
      { creatorId: 200, creator: 'bob' },
      { creatorId: 300, creator: 'carol' },
    ]);

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(paidExternalIds()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-1`,
      `challenge-winner-prize-${CHALLENGE_ID}-200-place-2`,
      `challenge-winner-prize-${CHALLENGE_ID}-300-place-3`,
    ]);
    expect(mockCreateChallengeWinner).toHaveBeenCalledTimes(3);
  });
});

// Parity with the cron path: the builder is called OUTSIDE the `withRetries` closure. Its output is
// deterministic so a rebuild would not move different money — but it increments the duplicate-pick
// counter on its drop branch, and `withRetries` re-invokes up to 4 times, so inside the closure a
// flaky payout would record up to 4x the placements actually dropped.
describe('endChallengeAndPickWinners — the payout is built ONCE, outside the retry closure', () => {
  const cleanPick = () =>
    llmWinners([
      { creatorId: 100, creator: 'alice' },
      { creatorId: 200, creator: 'bob' },
    ]);

  it('a payout that retries three times still builds the transactions exactly once', async () => {
    cleanPick();
    mockWithRetries.mockImplementation(async (fn: (remaining: number) => Promise<unknown>) => {
      await fn(3);
      await fn(2);
      return fn(1);
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    // The retry must genuinely have happened — otherwise this passes on a build that never retries.
    expect(mockCreatePrizes).toHaveBeenCalledTimes(3);
    expect(mockBuildWinnerPrizes).toHaveBeenCalledTimes(1);
  });

  it('every retry submits the SAME transaction array instance, not a rebuilt one', async () => {
    cleanPick();
    mockWithRetries.mockImplementation(async (fn: (remaining: number) => Promise<unknown>) => {
      await fn(3);
      return fn(2);
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const [first] = mockCreatePrizes.mock.calls[0];
    const [second] = mockCreatePrizes.mock.calls[1];
    // Identity, not deep equality: a rebuild yields an equal-but-distinct array, so `toEqual` would
    // pass on the very mutation this pins.
    expect(second).toBe(first);
  });

  it('does not rebuild on the happy path either — one build, one submit', async () => {
    cleanPick();

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(mockCreatePrizes).toHaveBeenCalledTimes(1);
    expect(mockBuildWinnerPrizes).toHaveBeenCalledTimes(1);
    // Winners are awarded, never paid directly: a direct payment would land in the pool's
    // currency, and the winner's claim would then conflict on the same key and pay nothing.
    const directWinnerPayments = mockCreateBuzzTransactionMany.mock.calls
      .flatMap(([txs]) => (txs ?? []) as { externalTransactionId: string }[])
      .filter((tx) => tx.externalTransactionId.startsWith('challenge-winner-prize-'));
    expect(directWinnerPayments).toEqual([]);
  });

  it("links each winner's notification to their own prize", async () => {
    cleanPick();
    mockCreatePrizes.mockImplementation(async (prizes: { userId: number }[]) =>
      prizes.map((prize) => ({ ...prize, id: prize.userId + 1000 }))
    );

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const { createNotification } = await import('~/server/services/notification.service');
    const sent = vi
      .mocked(createNotification)
      .mock.calls.map(([n]) => n as { type: string; userId: number; details: { prizeId?: number } })
      .filter((n) => n.type === 'challenge-winner');
    expect(sent.map((n) => [n.userId, n.details.prizeId])).toEqual([
      [100, 1100],
      [200, 1200],
    ]);
  });
});

// The moderator path is a SECOND completion path. Until this block existed it called
// getJudgedEntries and generateWinners directly, with no engine anywhere — so a pairwise challenge
// ended early by a mod paid out on absolute scores and discarded every comparison it had bought.
// Same challenge, same prize money, different winners depending on who ended it.
// The moderator path is a SECOND completion path. It used to call getJudgedEntries and
// generateWinners directly with no engine anywhere, so a pairwise challenge ended early by a mod
// paid out on absolute scores and discarded every comparison it had bought.
//
// It no longer runs that pipeline for a comparison engine at all: a close-time stage is minutes of
// LLM round-trips and does not belong in a tRPC mutation the moderator's browser is holding open.
// It ends the challenge and hands it to the completion cron, which is the same engine-aware path.
describe('endChallengeAndPickWinners — hands a comparison engine to the completion job', () => {
  const pairwiseEngine = {
    key: 'pairwise-ladder' as const,
    ranksFullField: true,
    shortlistSize: 15,
    recordEntry: vi.fn(),
    rankField: mockRankField,
    selectWinners: mockSelectWinners,
  };

  it('ends the challenge and queues it instead of judging inline', async () => {
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({ ...challengeRow, judgingEngine: 'pairwise-ladder' });

    const result = await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(result).toMatchObject({ success: true, queued: true });
    // endsAt in the past is what `getEndedActiveChallenges` selects on.
    const update = mockDbWrite.challenge.update.mock.calls.at(-1)?.[0] as {
      data: { endsAt: Date };
    };
    expect(update.data.endsAt).toBeInstanceOf(Date);
    expect(update.data.endsAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('closes submissions immediately, not when the completion job gets to it', async () => {
    // A moderator ending a challenge early is usually trying to STOP something. Leaving the
    // collection open until the next tick lets entries land in that window, get reviewed, and
    // become eligible for the prizes the mod was trying to close off.
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({ ...challengeRow, judgingEngine: 'pairwise-ladder' });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
    expect(vi.mocked(helpers.closeChallengeCollection)).toHaveBeenCalledTimes(1);
  });

  it('does not judge, pay, or claim on the way out', async () => {
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({ ...challengeRow, judgingEngine: 'pairwise-ladder' });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(mockGetJudgedEntries).not.toHaveBeenCalled();
    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    // Claiming would move it to Completing, where the cron — which only looks at Active — would
    // never pick it up.
    const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
    expect(vi.mocked(helpers.claimChallengeForCompletion)).not.toHaveBeenCalled();
  });

  // A moderator who just saw a success toast and no winners is LIKELY to click again, so this is
  // a sequence that will happen rather than a hypothetical one.
  it('is idempotent on a double-click: two clicks queue one completion, not two', async () => {
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({ ...challengeRow, judgingEngine: 'pairwise-ladder' });

    const first = await endChallengeAndPickWinners(CHALLENGE_ID);
    const second = await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(first).toMatchObject({ queued: true });
    expect(second).toMatchObject({ queued: true });
    // There is no queue to double up: both clicks write the same state — an endsAt in the past —
    // and the completion job takes it exactly once under claimChallengeForCompletion.
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    const updates = mockDbWrite.challenge.update.mock.calls.filter(
      (call) => (call[0] as { data: Record<string, unknown> }).data.endsAt
    );
    expect(updates).toHaveLength(2);
  });

  it('refuses once the completion job has claimed it, rather than re-queueing underneath it', async () => {
    // The claim moves the challenge to Completing. A third click then has to bounce off the status
    // guard — re-queueing here is what would put a second completion behind an in-flight one.
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({
      ...challengeRow,
      judgingEngine: 'pairwise-ladder',
      status: ChallengeStatus.Completing,
    });

    // Worded as "already being completed" rather than "must be Active": this is the ordinary
    // second click, and a moderator should not be told to fix something that is working.
    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
      /already being completed/
    );
    expect(mockDbWrite.challenge.update).not.toHaveBeenCalled();
  });

  describe('a moderator retry of a stuck completion (#3841)', () => {
    const stuck = (claimedMsAgo: number) => ({
      ...challengeRow,
      judgingEngine: 'pairwise-ladder',
      status: ChallengeStatus.Completing,
      endsAt: new Date('2026-11-01T00:00:00Z'),
      metadata: { completingClaimedAt: new Date(Date.now() - claimedMsAgo).toISOString() },
    });

    it('releases a claim older than the liveness floor and queues the challenge again', async () => {
      mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
      const row = stuck(2 * 60 * 60 * 1000);
      mockGetChallengeById.mockResolvedValue(row);

      await expect(endChallengeAndPickWinners(CHALLENGE_ID)).resolves.toMatchObject({
        queued: true,
      });

      expect(mockReleaseCompletionClaim).toHaveBeenCalledWith(
        CHALLENGE_ID,
        row.metadata.completingClaimedAt
      );
      // Already ended: the deadline stays where it was.
      expect(mockDbWrite.challenge.update).not.toHaveBeenCalled();
    });

    it('leaves a claim that may still be running alone', async () => {
      mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
      mockGetChallengeById.mockResolvedValue(stuck(10 * 60 * 1000));

      await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
        /already being completed/
      );
      expect(mockReleaseCompletionClaim).not.toHaveBeenCalled();
    });

    it('refuses when another run re-claimed it in between', async () => {
      mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
      mockGetChallengeById.mockResolvedValue(stuck(2 * 60 * 60 * 1000));
      mockReleaseCompletionClaim.mockResolvedValueOnce(false);

      await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
        /already being completed/
      );
    });
  });

  it('still says "must be Active" for a status that really is a mistake', async () => {
    mockResolveJudgingEngine.mockResolvedValue(pairwiseEngine);
    mockGetChallengeById.mockResolvedValue({
      ...challengeRow,
      judgingEngine: 'pairwise-ladder',
      status: ChallengeStatus.Completed,
    });

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
      /Challenge must be Active/
    );
  });

  it('still runs a legacy challenge inline, exactly as before', async () => {
    mockGetChallengeById.mockResolvedValue({ ...challengeRow, judgingEngine: 'legacy-absolute' });
    mockGetJudgedEntries.mockResolvedValue(JUDGED_ENTRIES);
    llmWinners([
      { creatorId: 200, creator: 'bob' },
      { creatorId: 100, creator: 'alice' },
    ]);

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const places = mockCreateChallengeWinner.mock.calls.map((call) => call[0]);
    expect(places.map((p: { userId: number }) => p.userId)).toEqual([200, 100]);
    // Every entry, so an emptied place can be refilled from below the cut or a user's next entry.
    expect(mockGetJudgedEntries.mock.calls[0][5]).toEqual({ limit: Infinity, perUserBest: false });
  });
});

describe('endChallengeAndPickWinners — settles once with the completion job', () => {
  const twoWinners = () =>
    llmWinners([
      { creatorId: 200, creator: 'bob' },
      { creatorId: 100, creator: 'alice' },
    ]);

  it('records the payout after the winner rows and before paying', async () => {
    twoWinners();

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(mockClaimChallengeSettlement).toHaveBeenCalledWith(
      expect.objectContaining({ challengeId: CHALLENGE_ID, kind: 'payout' })
    );
    const claimed = mockClaimChallengeSettlement.mock.invocationCallOrder[0];
    expect(mockCreateChallengeWinner.mock.invocationCallOrder.at(-1)!).toBeLessThan(claimed);
    expect(claimed).toBeLessThan(mockCreatePrizes.mock.invocationCallOrder[0]);
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledTimes(1);
  });

  it('pays nothing when the completion job settled the challenge first', async () => {
    twoWinners();
    // The cron took the claim over (or recorded a refund) while the moderator's request ran.
    mockClaimChallengeSettlement.mockResolvedValue(false);

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
      /already being completed/
    );
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
  });

  it('refuses, writing nothing, when a completion run already recorded a refund', async () => {
    const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
    twoWinners();
    mockDbWrite.challenge.findUnique.mockResolvedValueOnce({ metadata: { settlement: 'refund' } });

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/being refunded/),
    });
    expect(vi.mocked(helpers.claimChallengeForCompletion)).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockDbWrite.challenge.update).not.toHaveBeenCalled();
  });

  it('refuses, writing nothing, once refused closes reached the cap', async () => {
    const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
    const { CLOSE_REFUSAL_CAP } = await import(
      '~/server/games/daily-challenge/challenge-sendable-field'
    );
    twoWinners();
    mockDbWrite.challenge.findUnique.mockResolvedValueOnce({
      metadata: { closeRefusals: CLOSE_REFUSAL_CAP },
    });

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/complete with no winners/),
    });
    expect(vi.mocked(helpers.claimChallengeForCompletion)).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinners).not.toHaveBeenCalled();
    expect(mockClaimChallengeSettlement).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
  });

  it('never places or pays a pick withheld after review; the next entrant moves up', async () => {
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [2] });
    twoWinners(); // bob (image 2) first, then alice

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.place])).toEqual([
      [100, 1],
      [300, 2],
    ]);
    expect(paidExternalIds().sort()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-1`,
      `challenge-winner-prize-${CHALLENGE_ID}-300-place-2`,
    ]);
  });

  it("refills a withheld pick with that entrant's next sendable entry when it ranks next", async () => {
    // alice's best (1) is withheld after review; her second entry (4) outranks carol.
    mockGetJudgedEntries.mockResolvedValue([
      { imageId: 1, userId: 100, username: 'alice', summary: 'a1', score: 10 },
      { imageId: 4, userId: 100, username: 'alice', summary: 'a2', score: 9.5 },
      { imageId: 2, userId: 200, username: 'bob', summary: 'b', score: 9 },
      { imageId: 3, userId: 300, username: 'carol', summary: 'c', score: 8 },
    ]);
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [1] });
    twoWinners(); // bob first, then alice

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(
      mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.imageId, row.place])
    ).toEqual([
      [200, 2, 1],
      [100, 4, 2],
    ]);
    expect(paidExternalIds().sort()).toEqual([
      `challenge-winner-prize-${CHALLENGE_ID}-100-place-2`,
      `challenge-winner-prize-${CHALLENGE_ID}-200-place-1`,
    ]);
  });

  it('refuses, placing nothing, when every pick and entry is withheld; the refusal is counted', async () => {
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [1, 2, 3] });
    twoWinners();

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockClaimChallengeSettlement).not.toHaveBeenCalled();
    const counted = mockDbWrite.$queryRaw.mock.calls.some(
      ([query]: unknown[]) =>
        Array.isArray(query) && (query as string[]).join('').includes('closeRefusals')
    );
    expect(counted).toBe(true);
  });

  it('places the next sendable entrant below the shortlist when the whole shortlist is withheld', async () => {
    const utils = await import('~/server/games/daily-challenge/daily-challenge.utils');
    const config = await utils.getChallengeConfig();
    vi.mocked(utils.getChallengeConfig).mockResolvedValueOnce({ ...config, finalReviewAmount: 2 });
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [1, 2] });
    mockGenerateWinners.mockResolvedValue({
      process: 'recap',
      outcome: 'carol wins',
      model: 'test-model',
      usage: {},
      winners: [],
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    // Only the published recap ran; there was nobody to judge.
    expect(mockGenerateWinners).toHaveBeenCalledTimes(1);
    expect(mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.place])).toEqual([
      [300, 1],
    ]);
    expect(paidExternalIds()).toEqual([`challenge-winner-prize-${CHALLENGE_ID}-300-place-1`]);
  });

  it('writes no winner rows once its claim was revoked', async () => {
    const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
    vi.mocked(helpers.challengeClaimStillHeld).mockResolvedValueOnce(false);
    twoWinners();

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
      /already being completed/
    );
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockClaimChallengeSettlement).not.toHaveBeenCalled();
  });

  it('places the top sendable entrants when every judge pick names nobody', async () => {
    mockGenerateWinners.mockResolvedValue({
      process: 'llm',
      outcome: 'llm',
      model: 'test-model',
      usage: {},
      winners: [{ creatorId: 999, creator: 'ghost', reason: 'unknown' }],
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    expect(mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.place])).toEqual([
      [100, 1],
      [200, 2],
      [300, 3],
    ]);
    expect(paidExternalIds().length).toBe(3);
  });

  it('ends a refused early End now, so the completion job takes it', async () => {
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [1, 2, 3] });
    mockGetChallengeById.mockResolvedValue({
      ...challengeRow,
      endsAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    twoWinners();

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(mockDbWrite.challenge.update).toHaveBeenCalledWith({
      where: { id: CHALLENGE_ID },
      data: { endsAt: expect.any(Date) },
    });
  });

  it('counts a refused ranking, ends it now and refuses, placing nothing', async () => {
    const { CloseRefusedError } = await import(
      '~/server/games/daily-challenge/challenge-sendable-field'
    );
    mockRankField.mockRejectedValueOnce(new CloseRefusedError('withheld entries decide it', 2));
    mockGetChallengeById.mockResolvedValue({
      ...challengeRow,
      endsAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    twoWinners();

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringMatching(/withheld entries would decide the ranking/),
    });
    const counted = mockDbWrite.$queryRaw.mock.calls.some(
      ([query]: unknown[]) =>
        Array.isArray(query) && (query as string[]).join('').includes('closeRefusals')
    );
    expect(counted).toBe(true);
    const [{ data }] = mockDbWrite.challenge.update.mock.calls.at(-1)!;
    expect(data.endsAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(mockCreateChallengeWinners).not.toHaveBeenCalled();
    expect(mockCreatePrizes).not.toHaveBeenCalled();
    expect(mockClaimChallengeSettlement).not.toHaveBeenCalled();
  });

  it('publishes a recap naming only the final placements when a pick is withheld', async () => {
    answerSendableImages(mockDbWrite.$queryRaw, { withheld: [2] });
    mockGenerateWinners.mockResolvedValueOnce({
      process: 'llm',
      outcome: 'bob wins',
      model: 'test-model',
      usage: {},
      winners: [
        { creatorId: 200, creator: 'bob', reason: 'best' },
        { creatorId: 100, creator: 'alice', reason: 'second' },
      ],
    });
    mockGenerateWinners.mockResolvedValueOnce({
      process: 'llm',
      outcome: 'alice wins',
      model: 'test-model',
      usage: {},
      winners: [],
    });

    await endChallengeAndPickWinners(CHALLENGE_ID);

    const completion = mockCompleteChallengeIfClaimHeld.mock.calls.at(-1)?.[0] as {
      metadata: { completionSummary: { outcome?: string } };
    };
    expect(completion.metadata.completionSummary.outcome).toBe('alice wins');
    const decided = mockGenerateWinners.mock.calls[1][0].decidedWinners as { creatorId: number }[];
    expect(decided.map((winner) => winner.creatorId)).toEqual([100, 300]);
    const pool = mockGenerateWinners.mock.calls[1][0].entries as { creator: string }[];
    expect(pool.map((entry) => entry.creator)).not.toContain('bob');
    // Nor did the judge picking the winners see it.
    const judged = mockGenerateWinners.mock.calls[0][0].entries as { creator: string }[];
    expect(judged.map((entry) => entry.creator)).not.toContain('bob');
  });

  it('writes Completed only under its own claim', async () => {
    twoWinners();
    mockCompleteChallengeIfClaimHeld.mockResolvedValue(false);

    await expect(endChallengeAndPickWinners(CHALLENGE_ID)).rejects.toThrow(
      /already being completed/
    );
    expect(mockDbWrite.challenge.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'Completed' }) })
    );
  });
});
