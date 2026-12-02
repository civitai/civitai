import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import { challengeNotifications } from '~/server/notifications/challenge.notifications';
import { dbMock } from '~/__tests__/mocks/db.mock';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;
dbMock.dbWrite.challenge.update.mockResolvedValue(undefined);
dbMock.dbWrite.challenge.updateMany.mockResolvedValue({ count: 1 });
dbMock.dbWrite.prize.updateMany.mockResolvedValue({ count: 0 });
dbMock.dbWrite.challenge.findUnique.mockResolvedValue({ prizePool: 0, prizeDistribution: null });

describe('challenge-cancelled notification definition', () => {
  const def = (
    challengeNotifications as Record<string, (typeof challengeNotifications)['challenge-winner']>
  )['challenge-cancelled'];

  it('is registered as a non-toggleable System notification', () => {
    expect(def).toBeTruthy();
    expect(def.toggleable).toBe(false);
  });

  it('renders a message naming the challenge and the refunded pool amount, without implying a full refund', () => {
    const msg = def.prepareMessage({
      details: { challengeId: 42, challengeTitle: 'Neon Dreams', refundedBuzz: 175 },
    });
    expect(msg).toBeTruthy();
    expect(msg!.message).toContain('Neon Dreams');
    expect(msg!.message).toContain('175');
    expect(msg!.message.toLowerCase()).toMatch(/cancel/);
    // House cut (25/entry) is retained — copy must not claim a full refund.
    expect(msg!.message.toLowerCase()).not.toMatch(/full refund/);
    expect(msg!.url).toBe('/challenges/42');
  });
});

const {
  mockGetChallengeById,
  mockCloseChallengeCollection,
  mockRefundUserChallengeFunds,
  mockCreateNotification,
  mockIsFlipt,
  mockGetJudgedEntries,
  mockGenerateWinners,
  mockGetJudgingConfig,
  mockGetChallengeConfig,
  mockClaimChallengeVoidSettlement,
  mockCompleteChallengeIfClaimHeld,
  mockClaimChallengeSettlement,
} = vi.hoisted(() => ({
  mockClaimChallengeSettlement: vi.fn().mockResolvedValue(true),
  mockClaimChallengeVoidSettlement: vi.fn().mockResolvedValue('claimed'),
  mockCompleteChallengeIfClaimHeld: vi.fn().mockResolvedValue(true),
  mockGetChallengeById: vi.fn(),
  mockCloseChallengeCollection: vi.fn().mockResolvedValue(undefined),
  mockRefundUserChallengeFunds: vi.fn(),
  mockCreateNotification: vi.fn().mockResolvedValue(undefined),
  mockIsFlipt: vi.fn().mockResolvedValue(false),
  mockGetJudgedEntries: vi.fn(),
  mockGenerateWinners: vi.fn(),
  mockGetJudgingConfig: vi.fn().mockResolvedValue({
    judgeId: 1,
    userId: 999,
    sourceCollectionId: null,
    prompts: {},
    reviewTemplate: null,
  }),
  mockGetChallengeConfig: vi.fn().mockResolvedValue({
    defaultJudgeId: 1,
    defaultJudge: null,
    judgedTagId: 1,
    reviewMeTagId: 2,
    winnerCooldown: '7 day',
    finalReviewAmount: 10,
    maxScoredPerUser: 5,
    reviewAmount: { min: 6, max: 12 },
  }),
}));

vi.mock('~/server/games/daily-challenge/challenge-helpers', () => ({
  claimChallengeSettlement: mockClaimChallengeSettlement,
  completeChallengeIfClaimHeld: mockCompleteChallengeIfClaimHeld,
  readCompletionAttempt: vi.fn().mockResolvedValue(1),
  getChallengeById: mockGetChallengeById,
  closeChallengeCollection: mockCloseChallengeCollection,
  claimChallengeForCompletion: vi.fn().mockResolvedValue(true),
  challengeClaimStillHeld: vi.fn().mockResolvedValue(true),
  claimChallengeVoidSettlement: mockClaimChallengeVoidSettlement,
  buildChallengeModerationText: vi.fn(),
  createChallengeWinner: vi.fn(),
  distributePrizes: vi.fn(),
  getChallengeWinners: vi.fn(),
  getExistingWinnersForRetry: vi.fn().mockResolvedValue([]),
  resolveEventContext: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('~/server/games/daily-challenge/challenge-funding', () => ({
  chargeInitialPrize: vi.fn(),
  refundUserChallengeFunds: mockRefundUserChallengeFunds,
  reportPoolFundingShortfall: vi.fn(),
}));
vi.mock('~/server/services/notification.service', () => ({
  createNotification: mockCreateNotification,
}));
vi.mock('~/utils/logging', () => ({ createLogger: vi.fn(() => vi.fn()) }));

// endChallengeAndPickWinners (zero-winner branch tests below) pulls in a much wider module graph
// than voidChallenge — mirrors the working setup in
// src/server/services/__tests__/challenge-judging-categories-gate.service.test.ts.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return { ...actual, isFlipt: mockIsFlipt };
});
vi.mock('~/server/games/daily-challenge/daily-challenge.utils', () => ({
  getChallengeConfig: mockGetChallengeConfig,
  setChallengeConfig: vi.fn(),
  deriveChallengeNsfwLevel: vi.fn(() => 1),
  getJudgingConfig: mockGetJudgingConfig,
}));
vi.mock('~/server/games/daily-challenge/generative-content', () => ({
  generateArticle: vi.fn(),
  generateReview: vi.fn(),
  generateThemeElements: vi.fn(),
  generateWinners: mockGenerateWinners,
}));
vi.mock('~/server/jobs/daily-challenge-processing', () => ({
  getCoverOfModel: vi.fn(),
  getJudgedEntries: mockGetJudgedEntries,
}));
vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  createBuzzTransactionMany: vi.fn().mockResolvedValue(undefined),
  getTransactionByExternalId: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  createImage: vi.fn(),
  imagesForModelVersionsCache: { bust: vi.fn() },
}));
vi.mock('~/server/services/user.service', () => ({
  getCosmeticsForUsers: vi.fn(() => ({})),
  getProfilePicturesForUsers: vi.fn(() => ({})),
}));
vi.mock('~/server/services/challenge-eligibility.service', () => ({
  assertCanCreateUserChallenge: vi.fn(),
}));
vi.mock('~/server/integrations/moderation', () => ({
  extModeration: {},
}));
vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/utils/errorHandling', () => ({
  withRetries: vi.fn((fn: () => unknown) => fn()),
}));

const { voidChallenge, endChallengeAndPickWinners } = await import(
  '~/server/services/challenge.service'
);
const { ChallengeSource, ChallengeStatus } = await import('~/shared/utils/prisma/enums');

const CHALLENGE = {
  id: 7,
  status: ChallengeStatus.Active,
  collectionId: 55,
  createdById: 9,
  title: 'Retro Wave',
  entryFee: 100,
};

describe('voidChallenge — entrant cancellation notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetChallengeById.mockResolvedValue(CHALLENGE);
  });

  it('notifies distinct paying entrants (excluding the creator) after a refund', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 3 });
    mockDbRead.$queryRaw.mockResolvedValue([{ userId: 1 }, { userId: 2 }, { userId: 9 }]);

    await voidChallenge(7);

    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    const call = mockCreateNotification.mock.calls[0][0];
    expect(call.type).toBe('challenge-cancelled');
    expect([...call.userIds].sort()).toEqual([1, 2]);
    expect(call.details.challengeTitle).toBe('Retro Wave');
  });

  it('skips notification when nothing was refunded (no entry fee / no paid entrants)', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 0 });

    await voidChallenge(7);

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });

  it('is best-effort: a notification failure is swallowed, and the status flip to Cancelled still completes', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 3 });
    mockDbRead.$queryRaw.mockRejectedValue(new Error('transient DB error'));

    await expect(voidChallenge(7)).resolves.toEqual({ success: true, voided: true });

    expect(mockCreateNotification).not.toHaveBeenCalled();
    // The refund already happened, so money movement isn't blocked by the notification failure —
    // the status claim (Active/Scheduled -> Cancelled) must still have run.
    expect(mockClaimChallengeVoidSettlement).toHaveBeenCalledWith(7, {
      from: [ChallengeStatus.Active, ChallengeStatus.Scheduled],
    });
  });
});

const USER_CHALLENGE = {
  ...CHALLENGE,
  source: ChallengeSource.User,
  judgeId: null,
  judgingPrompt: null,
  eventId: null,
  judgingCategories: null,
  prizes: [],
};

describe('endChallengeAndPickWinners — zero-winner entrant cancellation notification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetChallengeById.mockResolvedValue(USER_CHALLENGE);
    mockGetChallengeConfig.mockResolvedValue({
      defaultJudgeId: 1,
      defaultJudge: null,
      judgedTagId: 1,
      reviewMeTagId: 2,
      winnerCooldown: '7 day',
      finalReviewAmount: 10,
      maxScoredPerUser: 5,
      reviewAmount: { min: 6, max: 12 },
    });
    mockGetJudgingConfig.mockResolvedValue({
      judgeId: 1,
      userId: 999,
      sourceCollectionId: null,
      prompts: {},
      reviewTemplate: null,
    });
    // No judged entries triggers the zero-winner refund branch — the one that reuses
    // notifyEntrantsOfCancellation, same as voidChallenge.
    mockGetJudgedEntries.mockResolvedValue([]);
  });

  it('notifies distinct paying entrants (excluding the creator) after a refund with no winners', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 2 });
    mockDbRead.$queryRaw.mockResolvedValue([{ userId: 1 }, { userId: 2 }, { userId: 9 }]);

    const result = await endChallengeAndPickWinners(7);

    // `queued` distinguishes "judging ran and found nobody" from "judging has not run yet" — this
    // is the former, and the moderator UI branches on it.
    expect(result).toEqual({ success: true, winnersCount: 0, queued: false });
    expect(mockCreateNotification).toHaveBeenCalledTimes(1);
    const call = mockCreateNotification.mock.calls[0][0];
    expect(call.type).toBe('challenge-cancelled');
    expect([...call.userIds].sort()).toEqual([1, 2]);
    expect(mockCompleteChallengeIfClaimHeld).toHaveBeenCalledWith(
      expect.objectContaining({ challengeId: 7 })
    );
  });

  it('refunds nothing when the completion job settled the challenge first', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 2 });
    mockClaimChallengeSettlement.mockResolvedValueOnce(false);

    await expect(endChallengeAndPickWinners(7)).rejects.toThrow(/already being completed/);
    expect(mockRefundUserChallengeFunds).not.toHaveBeenCalled();
    expect(mockCompleteChallengeIfClaimHeld).not.toHaveBeenCalled();
  });

  it('skips notification when nothing was refunded', async () => {
    mockRefundUserChallengeFunds.mockResolvedValue({ refundedEntries: 0 });

    await endChallengeAndPickWinners(7);

    expect(mockCreateNotification).not.toHaveBeenCalled();
  });
});
