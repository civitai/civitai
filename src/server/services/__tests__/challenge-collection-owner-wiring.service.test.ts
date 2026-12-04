import { describe, it, expect, vi, beforeEach } from 'vitest';
import type * as ChallengeJudgeService from '~/server/services/challenge-judge.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

// JUDGE_USER_ID/CREATOR_USER_ID must be defined inside vi.hoisted() itself: its callback runs
// before any top-level `const` in this file initializes, so referencing an outer const here
// throws a TDZ error ("Cannot access 'JUDGE_USER_ID' before initialization").
const { mockTx, mockCreateImage, mockGetChallengeConfig, JUDGE_USER_ID, CREATOR_USER_ID } =
  vi.hoisted(() => {
    const JUDGE_USER_ID = 8_675_309;
    const CREATOR_USER_ID = 42;
    const tx = {
      challenge: {
        update: vi.fn().mockResolvedValue({ id: 1 }),
        create: vi.fn().mockResolvedValue({ id: 2, collectionId: 10 }),
      },
      challengeEngagement: {
        create: vi.fn().mockResolvedValue({}),
      },
      collection: {
        create: vi.fn().mockResolvedValue({ id: 10 }),
        update: vi.fn().mockResolvedValue({ id: 10 }),
        findUnique: vi.fn().mockResolvedValue({ metadata: {} }),
      },
    };
    return {
      JUDGE_USER_ID,
      CREATOR_USER_ID,
      mockTx: tx,
      mockCreateImage: vi.fn(),
      mockGetChallengeConfig: vi.fn().mockResolvedValue({ defaultJudgeId: 1 }),
    };
  });

// Not canonical defaults, so they are stated rather than inherited. `beforeEach` re-arms both,
// but the module-scope copies keep the file's own `tx` reachable before the first case runs.
mockDbRead.challengeJudge.findUnique.mockResolvedValue({ userId: JUDGE_USER_ID });
mockDbRead.image.findFirst.mockResolvedValue({ id: 1 });
mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(mockTx));

vi.mock('~/server/flipt/client', () => ({
  FLIPT_FEATURE_FLAGS: {},
  isFlipt: vi.fn().mockResolvedValue(false),
}));

vi.mock('~/server/games/daily-challenge/challenge-helpers', () => ({
  claimChallengeForCompletion: vi.fn(),
  closeChallengeCollection: vi.fn(),
  createChallengeWinner: vi.fn(),
  getChallengeById: vi.fn(),
  getChallengeWinners: vi.fn().mockResolvedValue([]),
  getExistingWinnersForRetry: vi.fn().mockResolvedValue([]),
  resolveEventContext: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/daily-challenge.utils', () => ({
  getChallengeConfig: mockGetChallengeConfig,
  setChallengeConfig: vi.fn(),
  deriveChallengeNsfwLevel: vi.fn(() => 1),
  getJudgingConfig: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/generative-content', () => ({
  generateThemeElements: vi.fn().mockResolvedValue([]),
  generateWinners: vi.fn(),
}));

vi.mock('~/server/jobs/daily-challenge-processing', () => ({ getJudgedEntries: vi.fn() }));
vi.mock('~/server/search-index', () => ({ collectionsSearchIndex: { queueUpdate: vi.fn() } }));

vi.mock('~/server/services/image.service', () => ({
  createImage: mockCreateImage,
  imagesForModelVersionsCache: { bust: vi.fn(), fetch: vi.fn(() => ({})) },
}));

vi.mock('~/server/services/user.service', () => ({
  getCosmeticsForUsers: vi.fn(() => ({})),
  getProfilePicturesForUsers: vi.fn(() => ({})),
}));

vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  createBuzzTransactionMany: vi.fn(),
}));

vi.mock('~/server/services/challenge-category.service', () => ({
  resolveJudgingCategories: vi.fn().mockResolvedValue(null),
}));

vi.mock('~/server/services/challenge-eligibility.service', () => ({
  assertCanCreateUserChallenge: vi.fn(),
  assertUserInGoodStanding: vi.fn(),
  assertUserAccountInGoodStanding: vi.fn(),
}));

vi.mock('~/server/services/challenge-judge.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ChallengeJudgeService>()),
  getUserSelectableJudges: vi.fn().mockResolvedValue([{ id: 3 }]),
}));

vi.mock('~/server/services/text-moderation.service', () => ({
  submitTextModeration: vi.fn(),
}));

const { upsertChallenge, upsertUserChallenge } = await import(
  '~/server/services/challenge.service'
);

const baseInput = {
  title: 'Test challenge',
  description: 'A description',
  startsAt: new Date('2026-08-01T00:00:00Z'),
  endsAt: new Date('2026-08-05T00:00:00Z'),
  visibleAt: new Date('2026-07-29T00:00:00Z'),
  coverImage: { id: 1 },
  prizes: [],
  userId: CREATOR_USER_ID,
};

describe('upsertChallenge (create) — collection ownership', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead.challengeJudge.findUnique.mockResolvedValue({ userId: JUDGE_USER_ID });
    mockGetChallengeConfig.mockResolvedValue({ defaultJudgeId: 1 });
    mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(mockTx));
  });

  it('assigns the entry collection to the judge account, not the caller', async () => {
    await upsertChallenge({ ...baseInput, judgeId: 3 } as never);

    expect(mockTx.collection.create).toHaveBeenCalledTimes(1);
    const callArg = mockTx.collection.create.mock.calls[0][0];
    expect(callArg.data.userId).toBe(JUDGE_USER_ID);
    expect(callArg.data.userId).not.toBe(CREATOR_USER_ID);
    expect(mockDbRead.challengeJudge.findUnique).toHaveBeenCalledWith({
      where: { id: 3 },
      select: { userId: true },
    });
  });

  it('does not open a transaction when no judge can be resolved', async () => {
    mockDbRead.challengeJudge.findUnique.mockResolvedValue(null);

    await expect(upsertChallenge({ ...baseInput, judgeId: 3 } as never)).rejects.toThrow(
      /no challenge judge/i
    );
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });

  it('refuses a participation-banned moderator before anything is written', async () => {
    mockDbWrite.user.findUnique.mockResolvedValueOnce({
      meta: { contestBanDetails: { bannedAt: '2026-11-28T00:00:00.000Z' } },
    } as never);

    await expect(upsertChallenge({ ...baseInput, judgeId: 3 } as never)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });
});

describe('upsertUserChallenge (create) — collection ownership', () => {
  const userInput = {
    title: 'User challenge',
    description: 'A description',
    startsAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
    endsAt: new Date(Date.now() + 96 * 60 * 60 * 1000),
    coverImage: { id: 1 },
    maxEntriesPerUser: 5,
    entryFee: 0,
    initialPrizeBuzz: 0,
    judgeId: 3,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockDbRead.challengeJudge.findUnique.mockResolvedValue({ userId: JUDGE_USER_ID });
    mockGetChallengeConfig.mockResolvedValue({ defaultJudgeId: 1 });
    mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => unknown) => cb(mockTx));
  });

  it('assigns the entry collection to the judge account, not the creator', async () => {
    await upsertUserChallenge({
      ...userInput,
      userId: CREATOR_USER_ID,
      buzzType: 'yellow',
    } as never);

    expect(mockTx.collection.create).toHaveBeenCalledTimes(1);
    const callArg = mockTx.collection.create.mock.calls[0][0];
    expect(callArg.data.userId).toBe(JUDGE_USER_ID);
    expect(callArg.data.userId).not.toBe(CREATOR_USER_ID);
    expect(callArg.data.mode).toBe('Contest');

    // Creator auto-tracks their own challenge (see challenge.service.ts upsertUserChallenge).
    expect(mockTx.challengeEngagement.create).toHaveBeenCalledWith({
      data: { type: 'Notify', challengeId: 2, userId: CREATOR_USER_ID },
    });
  });

  it('does not open a transaction when no judge can be resolved', async () => {
    mockDbRead.challengeJudge.findUnique.mockResolvedValue(null);

    await expect(
      upsertUserChallenge({
        ...userInput,
        userId: CREATOR_USER_ID,
        buzzType: 'yellow',
      } as never)
    ).rejects.toThrow(/no challenge judge/i);
    expect(mockDbWrite.$transaction).not.toHaveBeenCalled();
  });
});
