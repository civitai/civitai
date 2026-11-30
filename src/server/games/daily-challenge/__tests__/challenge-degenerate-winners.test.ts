import { describe, it, expect, vi, beforeEach } from 'vitest';
import { answerSendableImages } from '~/__tests__/mocks/sendable-images';
import type * as FliptClient from '~/server/flipt/client';
import { freshPersistedWinner, winnersVia } from './persisted-winner.fixture';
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

// Verifies Task 10: pickWinnersForChallenge skips the LLM winner-pick (generateWinners) when
// fewer than 2 distinct entrants were judged. generateWinners is asked to pick "exactly 3"
// winners, which is semantically broken with 0-1 entrants — so the guard awards the sole
// entrant place 1 deterministically via the existing createChallengeWinner path, or (0 judged
// entries) falls straight through to the pre-existing zero-winner refund/complete path.
//
// Mocking mirrors daily-challenge-processing.judging-categories.test.ts: `~/server/events` is
// stubbed to cut its heavy transitive chain, calculateWeightedScore/SCORE_WEIGHTS are pulled in
// real from daily-challenge-scoring so entry ranking math is genuine, everything else touching
// DB/LLM/buzz is mocked at the module boundary.

const {
  mockGetChallengeConfig,
  mockGetJudgingConfig,
  mockEndChallenge,
  mockGetActiveChallenges,
  mockGenerateWinners,
  mockClaimChallengeForCompletion,
  mockGetExistingWinnersForRetry,
  mockResolveEventContext,
  mockUpdateChallengeStatus,
  mockCompleteChallengeIfClaimHeld,
  mockRefundUserChallengeFunds,
  mockCreateNotification,
  mockCreateChallengeWinner,
  mockGetChallengeById,
} = vi.hoisted(() => ({
  mockGetChallengeConfig: vi.fn(),
  mockGetJudgingConfig: vi.fn(),
  mockEndChallenge: vi.fn().mockResolvedValue(undefined),
  mockGetActiveChallenges: vi.fn(),
  mockGenerateWinners: vi.fn(),
  mockClaimChallengeForCompletion: vi.fn().mockResolvedValue(true),
  mockGetExistingWinnersForRetry: vi.fn().mockResolvedValue([]),
  mockResolveEventContext: vi.fn().mockResolvedValue(undefined),
  mockUpdateChallengeStatus: vi.fn().mockResolvedValue(undefined),
  mockCompleteChallengeIfClaimHeld: vi.fn().mockResolvedValue(true),
  mockRefundUserChallengeFunds: vi.fn().mockResolvedValue({ refundedEntries: 0 }),
  mockCreateNotification: vi.fn().mockResolvedValue(undefined),
  mockCreateChallengeWinner: vi.fn(),
  mockGetChallengeById: vi.fn().mockResolvedValue(null),
}));

vi.mock('~/server/events', () => ({
  eventEngine: { processEngagement: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: vi.fn().mockResolvedValue(false) };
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
  challengeClaimStillHeld: vi.fn().mockResolvedValue(true),
  claimChallengeSettlement: vi.fn().mockResolvedValue(true),
  completeChallengeIfClaimHeld: mockCompleteChallengeIfClaimHeld,
  claimChallengeForCompletion: mockClaimChallengeForCompletion,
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
  updateChallengeStatus: mockUpdateChallengeStatus,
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

vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));

vi.mock('~/server/services/reaction.service', () => ({
  toggleReaction: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('~/server/games/daily-challenge/challenge-funding', () => ({
  refundUserChallengeFunds: mockRefundUserChallengeFunds,
  buildWinnerPrizes: vi.fn().mockReturnValue([]),
  getChallengeBuzzType: vi.fn().mockResolvedValue('user'),
  reportPoolFundingShortfall: vi.fn(),
}));

vi.mock('~/utils/logging', () => ({
  createLogger: vi.fn(() => vi.fn()),
}));

const { pickWinnersForChallenge } = await import('~/server/jobs/daily-challenge-processing');
const { ChallengeSource } = await import('~/shared/utils/prisma/enums');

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

function mockChallengeJudgeRow(source: string) {
  mockDbReadQueryRaw.mockResolvedValueOnce([
    { judgeId: null, judgingPrompt: null, eventId: null, source, judgingCategories: null },
  ]);
}

function mockJudgedEntryRows(
  rows: Array<{ imageId: number; userId: number; username: string; score?: number }>
) {
  mockDbReadQueryRaw.mockResolvedValueOnce(
    rows.map(({ score, ...row }) => ({
      ...row,
      note: JSON.stringify({
        score: score
          ? { theme: score, aesthetic: score, humor: score, wittiness: score }
          : { theme: 10, aesthetic: 8, humor: 8, wittiness: 8 },
        summary: `entry by ${row.username}`,
      }),
    }))
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  answerSendableImages(mockDbWriteQueryRaw);
  mockDbWriteExecuteRaw.mockResolvedValue(1);
  mockGetChallengeConfig.mockResolvedValue(BASE_CONFIG);
  mockGetJudgingConfig.mockResolvedValue(JUDGING_CONFIG);
  mockEndChallenge.mockResolvedValue(undefined);
  mockClaimChallengeForCompletion.mockResolvedValue(true);
  mockGetExistingWinnersForRetry.mockResolvedValue([]);
  mockResolveEventContext.mockResolvedValue(undefined);
  mockUpdateChallengeStatus.mockResolvedValue(undefined);
  mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 0 });
  mockDbWriteChallengeFindUnique.mockResolvedValue({ prizePool: 0, prizeDistribution: null });
  // Resolve to the PERSISTED row (fresh insert), the real return shape. Resolving `1` here left the
  // sole-entrant reconcile on its degrade path — see persisted-winner.fixture.
  mockCreateChallengeWinner.mockImplementation(
    async (input: { place: number; buzzAwarded: number; pointsAwarded?: number }) =>
      freshPersistedWinner(input)
  );
  mockGetChallengeById.mockResolvedValue(null);
});

describe('pickWinnersForChallenge degenerate guard', () => {
  it('does not call generateWinners with a single distinct entrant, and awards them place 1', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([{ imageId: 1, userId: 100, username: 'alice' }]);
    // Fixed-rubric path (categories undefined) applies the global winner-cooldown filter via
    // dbWrite.$queryRaw before ranking — one entry means it runs; empty = nobody excluded.
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).toHaveBeenCalledTimes(1);
    expect(mockCreateChallengeWinner).toHaveBeenCalledWith(
      expect.objectContaining({
        challengeId: 1,
        userId: 100,
        imageId: 1,
        place: 1,
        buzzAwarded: 500,
      })
    );
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
  });

  it('never places a legacy sole entry withheld after review; the refusal is counted', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([{ imageId: 1, userId: 100, username: 'alice' }]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    answerSendableImages(mockDbWriteQueryRaw, {
      withheld: [1],
      otherwise: async (query) =>
        (query as string[]).join('').includes('closeRefusals') ? [{ refusals: 1 }] : [],
    });

    await expect(pickWinnersForChallenge(currentChallenge, BASE_CONFIG)).rejects.toThrow(
      /no placement may be sent/
    );
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    const counted = mockDbWriteQueryRaw.mock.calls.some(
      ([query]) => Array.isArray(query) && (query as string[]).join('').includes('closeRefusals')
    );
    expect(counted).toBe(true);
  });

  it("places a sole entrant's next sendable entry when their best is withheld after review", async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice', score: 9 },
      { imageId: 2, userId: 100, username: 'alice', score: 6 },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    answerSendableImages(mockDbWriteQueryRaw, { withheld: [1] });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.imageId])).toEqual([
      [100, 2],
    ]);
    expect(mockCreateChallengeWinner).toHaveBeenCalledWith(
      expect.objectContaining({ place: 1, buzzAwarded: 500 })
    );
  });

  it("refills a withheld legacy pick with that entrant's next sendable entry when it ranks next", async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice', score: 10 },
      { imageId: 4, userId: 100, username: 'alice', score: 9 },
      { imageId: 2, userId: 200, username: 'bob', score: 8 },
      { imageId: 3, userId: 300, username: 'carol', score: 7 },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    answerSendableImages(mockDbWriteQueryRaw, { withheld: [1] });
    mockGenerateWinners.mockResolvedValue({
      process: 'llm',
      outcome: 'llm-picked',
      model: 'test-model',
      usage: {},
      winners: [
        { creator: 'bob', creatorId: 200, reason: 'best' },
        { creator: 'alice', creatorId: 100, reason: 'second' },
      ],
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(
      mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.imageId, row.place])
    ).toEqual([
      [200, 2, 1],
      [100, 4, 2],
    ]);
  });

  it('completes a legacy challenge refunded once its withheld-winner refusals reach the cap', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([{ imageId: 1, userId: 100, username: 'alice' }]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    answerSendableImages(mockDbWriteQueryRaw, {
      withheld: [1],
      otherwise: async (query) =>
        (query as string[]).join('').includes('closeRefusals') ? [{ refusals: 24 }] : [],
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledTimes(1);
  });

  it('never places or pays a legacy judge pick withheld after review; the next entrant moves up', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
      { imageId: 3, userId: 300, username: 'carol' },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    answerSendableImages(mockDbWriteQueryRaw, { withheld: [1] });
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

    const placed = mockCreateChallengeWinner.mock.calls.map(([row]) => row.userId);
    expect(placed).not.toContain(100);
    expect(placed).toHaveLength(2);
    expect(mockCreateChallengeWinner).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 200, place: 1 })
    );
  });

  describe('the published recap names only the final placements (legacy)', () => {
    const storedOutcome = () =>
      (
        mockCompleteChallengeIfClaimHeld.mock.calls.at(-1)?.[0] as {
          metadata?: { completionSummary?: { outcome?: string } };
        }
      )?.metadata?.completionSummary?.outcome;
    const threeEntrants = () => {
      mockChallengeJudgeRow(ChallengeSource.System);
      mockJudgedEntryRows([
        { imageId: 1, userId: 100, username: 'alice' },
        { imageId: 2, userId: 200, username: 'bob' },
        { imageId: 3, userId: 300, username: 'carol' },
      ]);
      mockDbWriteQueryRaw.mockResolvedValueOnce([]);
      answerSendableImages(mockDbWriteQueryRaw, { withheld: [1] });
      // The judge picks alice, whose entry is withheld at close; its prose names her.
      mockGenerateWinners.mockResolvedValueOnce({
        process: 'judged',
        outcome: 'alice wins',
        model: 'test-model',
        usage: {},
        winners: [
          { creator: 'alice', creatorId: 100, reason: 'best' },
          { creator: 'bob', creatorId: 200, reason: 'second' },
        ],
      });
    };

    it('publishes a recap about the final placements, from sendable entries only, when a judge pick is withheld', async () => {
      threeEntrants();
      mockGenerateWinners.mockResolvedValueOnce({
        process: 'judged',
        outcome: 'bob wins',
        model: 'test-model',
        usage: {},
        winners: [],
      });

      await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

      expect(storedOutcome()).toBe('bob wins');
      const decided = mockGenerateWinners.mock.calls[1][0].decidedWinners as {
        creatorId: number;
      }[];
      expect(decided.map((winner) => winner.creatorId)).not.toContain(100);
      // The writer never sees the withheld entry, not even as a runner-up.
      const pool = mockGenerateWinners.mock.calls[1][0].entries as { creator: string }[];
      expect(pool.map((entry) => entry.creator)).not.toContain('alice');
      expect(pool.map((entry) => entry.creator)).toEqual(expect.arrayContaining(['bob', 'carol']));
    });

    it('never hands a withheld entry to the judge picking the winners', async () => {
      threeEntrants();
      mockGenerateWinners.mockResolvedValueOnce({
        process: 'judged',
        outcome: 'bob wins',
        model: 'test-model',
        usage: {},
        winners: [],
      });

      await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

      const judged = mockGenerateWinners.mock.calls[0][0] as {
        entries: { creator: string }[];
        decidedWinners?: unknown;
      };
      expect(judged.decidedWinners).toBeUndefined();
      expect(judged.entries.map((entry) => entry.creator).sort()).toEqual(['bob', 'carol']);
    });

    it('stores no recap when the rewrite fails, never the one naming the withheld creator', async () => {
      threeEntrants();
      mockGenerateWinners.mockRejectedValueOnce(new Error('llm down'));

      await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

      expect(storedOutcome()).toBeUndefined();
      expect(mockCreateChallengeWinner).toHaveBeenCalled();
    });
  });

  describe('every shortlisted entry withheld (legacy)', () => {
    const SHORTLIST = 2;
    const scoredRows = () =>
      mockDbReadQueryRaw.mockResolvedValueOnce(
        [
          { imageId: 1, userId: 100, username: 'alice', theme: 10 },
          { imageId: 2, userId: 200, username: 'bob', theme: 9 },
          { imageId: 3, userId: 300, username: 'carol', theme: 2 },
        ].map(({ theme, ...row }) => ({
          ...row,
          note: JSON.stringify({
            score: { theme, aesthetic: theme, humor: theme, wittiness: theme },
            summary: `entry by ${row.username}`,
          }),
        }))
      );
    const close = () => {
      const config = { ...(BASE_CONFIG as object), finalReviewAmount: SHORTLIST } as never;
      mockGetChallengeConfig.mockResolvedValue(config);
      return pickWinnersForChallenge(currentChallenge, config);
    };
    const settlementKinds = async () => {
      const helpers = await import('~/server/games/daily-challenge/challenge-helpers');
      return vi
        .mocked(helpers.claimChallengeSettlement)
        .mock.calls.map(([input]) => (input as { kind: string }).kind);
    };

    it('places and pays the next sendable entrant below the shortlist, without judging', async () => {
      mockChallengeJudgeRow(ChallengeSource.System);
      scoredRows();
      mockDbWriteQueryRaw.mockResolvedValueOnce([]);
      answerSendableImages(mockDbWriteQueryRaw, { withheld: [1, 2] });
      mockGenerateWinners.mockResolvedValue({
        process: 'recap',
        outcome: 'carol wins',
        model: 'test-model',
        usage: {},
        winners: [],
      });

      await close();

      // Only the published recap ran; there was nobody to judge.
      expect(mockGenerateWinners).toHaveBeenCalledTimes(1);
      expect(mockGenerateWinners.mock.calls[0][0].decidedWinners).toEqual([
        expect.objectContaining({ creatorId: 300, place: 1 }),
      ]);
      expect(mockCreateChallengeWinner.mock.calls.map(([row]) => [row.userId, row.place])).toEqual([
        [300, 1],
      ]);
      expect(await settlementKinds()).toContain('payout');
    });

    it('refuses and counts the close when nobody may be sent, writing and paying nothing', async () => {
      mockChallengeJudgeRow(ChallengeSource.System);
      scoredRows();
      mockDbWriteQueryRaw.mockResolvedValueOnce([]);
      answerSendableImages(mockDbWriteQueryRaw, {
        withheld: [1, 2, 3],
        otherwise: async (query) =>
          (query as string[]).join('').includes('closeRefusals') ? [{ refusals: 1 }] : [],
      });

      await expect(close()).rejects.toThrow(/no placement may be sent/);

      expect(mockGenerateWinners).not.toHaveBeenCalled();
      expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
      expect(await settlementKinds()).not.toContain('payout');
      const counted = mockDbWriteQueryRaw.mock.calls.some(
        ([query]) => Array.isArray(query) && (query as string[]).join('').includes('closeRefusals')
      );
      expect(counted).toBe(true);
    });
  });

  it('places the top sendable entrant when every judge pick names nobody', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
    mockJudgedEntryRows([
      { imageId: 1, userId: 100, username: 'alice' },
      { imageId: 2, userId: 200, username: 'bob' },
    ]);
    mockDbWriteQueryRaw.mockResolvedValueOnce([]);
    // Every pick names a creatorId that matches no entry, so nobody resolves.
    mockGenerateWinners.mockResolvedValue({
      process: 'llm',
      outcome: 'llm',
      model: 'test-model',
      usage: {},
      winners: [{ creator: 'ghost', creatorId: 999, reason: 'unknown' }],
    });

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    const placed = mockCreateChallengeWinner.mock.calls.map(([row]) => row);
    expect(placed.length).toBeGreaterThan(0);
    expect(placed[0]).toMatchObject({ place: 1, buzzAwarded: 500 });
    expect(placed.map((row) => row.userId).sort()).toEqual([100, 200]);
  });

  it('calls generateWinners when there are 2+ distinct entrants (guard does not over-trigger)', async () => {
    mockChallengeJudgeRow(ChallengeSource.System);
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

    // The judge's pick, then the published recap about the final placements.
    expect(mockGenerateWinners).toHaveBeenCalledTimes(2);
    expect(mockCreateChallengeWinner).toHaveBeenCalledTimes(2);
  });

  it('0 judged entries: takes the existing zero-winner refund/complete path without calling generateWinners', async () => {
    mockChallengeJudgeRow(ChallengeSource.User);
    // userBestEntries query returns no rows -> getJudgedEntries short-circuits to [] before the
    // winner-cooldown query ever runs (User source also skips cooldown regardless).
    mockDbReadQueryRaw.mockResolvedValueOnce([]);

    await pickWinnersForChallenge(currentChallenge, BASE_CONFIG);

    expect(mockGenerateWinners).not.toHaveBeenCalled();
    expect(mockCreateChallengeWinner).not.toHaveBeenCalled();
    expect(mockRefundUserChallengeFunds).toHaveBeenCalledWith(1);
    // A field emptied by bans still refunds the banned entrants' waiting paid reviews.
    const { refundBannedEntrantReviews } = await import(
      '~/server/games/daily-challenge/challenge-rewards'
    );
    expect(refundBannedEntrantReviews).toHaveBeenCalledTimes(1);
    expect(refundBannedEntrantReviews).toHaveBeenCalledWith(
      expect.objectContaining({ challengeId: 1, reviewMeTagId: 12 })
    );
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledWith(
      expect.objectContaining({ challengeId: 1 })
    );
  });
});
