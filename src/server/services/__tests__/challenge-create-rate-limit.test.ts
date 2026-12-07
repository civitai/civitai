import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { withRetryText } from '~/utils/rate-limit';
const mockDbRead = dbMock.dbRead;

const { mockGetHighestTierSubscription } = vi.hoisted(() => ({
  mockGetHighestTierSubscription: vi.fn(),
}));

vi.mock('~/server/services/subscriptions.service', () => ({
  getHighestTierSubscription: mockGetHighestTierSubscription,
}));

const {
  assertUnderDailyCreateLimit,
  assertCanCreateUserChallenge,
  assertUnderActiveChallengeLimit,
} = await import('~/server/services/challenge-eligibility.service');
const { assertCanCreateCrucible } = await import('~/server/services/crucible-eligibility.service');
const { resetUsageLimitConfigCache } = await import('~/server/services/usage-limit-config.service');
const { rateLimitMetaOf } = await import('~/server/utils/rate-limit-error');
const { getUsageLimitDef } = await import('~/shared/constants/usage-limits');
const CHALLENGE_CREATE_DAILY_LIMIT = getUsageLimitDef('challenges.daily').base;

const USER_ID = 42;

// In good standing, well under the active-challenge cap, so only the daily-create
// limit is exercised when assertCanCreateUserChallenge is tested end-to-end.
function mockGoodStanding() {
  mockDbRead.user.findUnique.mockResolvedValue({
    meta: { scores: { total: 999_999 } },
    bannedAt: null,
    muted: false,
    deletedAt: null,
  });
  mockDbRead.userStrike.aggregate.mockResolvedValue({ _sum: { points: 0 } });
  mockGetHighestTierSubscription.mockResolvedValue({ tier: 'gold' });
}

beforeEach(() => {
  mockDbRead.keyValue.findUnique.mockResolvedValue(null);
  resetUsageLimitConfigCache();
});

describe('assertUnderDailyCreateLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses at the daily create limit with a 429 naming it, free again when the oldest ages out', async () => {
    mockDbRead.challenge.count.mockResolvedValue(CHALLENGE_CREATE_DAILY_LIMIT);
    mockDbRead.challenge.findFirst.mockResolvedValue({
      createdAt: new Date(Date.now() - 22 * 60 * 60 * 1000),
    });
    const error = await assertUnderDailyCreateLimit(USER_ID).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: expect.stringMatching(/at most 5 challenges in any 24 hours/i),
    });
    expect(rateLimitMetaOf(error)).toMatchObject({
      id: 'challenges.daily',
      retryAfterSeconds: 2 * 60 * 60,
      limit: 5,
      used: 5,
    });
  });

  it('throws when the user has exceeded the daily create limit', async () => {
    mockDbRead.challenge.count.mockResolvedValue(CHALLENGE_CREATE_DAILY_LIMIT + 3);
    await expect(assertUnderDailyCreateLimit(USER_ID)).rejects.toThrow();
  });

  it('does not throw when the user is under the daily create limit', async () => {
    mockDbRead.challenge.count.mockResolvedValue(CHALLENGE_CREATE_DAILY_LIMIT - 1);
    await expect(assertUnderDailyCreateLimit(USER_ID)).resolves.toEqual({
      limit: CHALLENGE_CREATE_DAILY_LIMIT,
      recentCount: CHALLENGE_CREATE_DAILY_LIMIT - 1,
    });
  });

  it('queries with a 24h window scoped to the user and User source', async () => {
    mockDbRead.challenge.count.mockResolvedValue(0);
    const before = Date.now();
    await assertUnderDailyCreateLimit(USER_ID);

    expect(mockDbRead.challenge.count).toHaveBeenCalledTimes(1);
    const args = mockDbRead.challenge.count.mock.calls[0][0];
    expect(args.where.createdById).toBe(USER_ID);
    expect(args.where.source).toBe('User');
    const cutoff = args.where.createdAt.gt as Date;
    expect(cutoff.getTime()).toBeGreaterThan(before - 24 * 60 * 60 * 1000 - 1000);
    expect(cutoff.getTime()).toBeLessThanOrEqual(before - 24 * 60 * 60 * 1000 + 1000);
  });
});

describe('assertCanCreateUserChallenge (daily limit wiring)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGoodStanding();
  });

  it('rejects creation once the daily limit is reached, even with room under the active-challenge cap', async () => {
    mockDbRead.challenge.count.mockResolvedValue(CHALLENGE_CREATE_DAILY_LIMIT);
    await expect(assertCanCreateUserChallenge(USER_ID)).rejects.toThrow(
      /at most 5 challenges in any 24 hours/i
    );
  });

  it('allows creation when under both the daily and active-challenge limits', async () => {
    mockDbRead.challenge.count.mockResolvedValue(0);
    await expect(assertCanCreateUserChallenge(USER_ID)).resolves.toBeUndefined();
  });
});

// The create-requirements modal is shared with crucibles, so both refusals state the limit the same way.
describe('assertUnderActiveChallengeLimit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('states the cap as running at once, with every tier', async () => {
    mockGetHighestTierSubscription.mockResolvedValue({ tier: 'silver' });
    mockDbRead.challenge.count.mockResolvedValue(3);

    const error = await assertUnderActiveChallengeLimit(USER_ID).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message:
        "You've reached your limit of 3 challenges running at once for your membership tier (Free 1, Founder and Bronze 2, Silver 3, Gold 5). You can try again once one of them ends.",
    });
    expect(rateLimitMetaOf(error)).toMatchObject({ id: 'challenges.active', limit: 3, used: 3 });
    // No clock time frees a slot, so the toast must not add "Try again at <time>".
    const { message } = error as Error;
    expect(withRetryText(message, rateLimitMetaOf(error))).toBe(message);
  });

  it('reads the tier limits from the usage-limits row, in the cap and in its wording', async () => {
    mockDbRead.keyValue.findUnique.mockResolvedValue({
      value: { version: 1, limits: { 'challenges.active': { byTier: { silver: { limit: 4 } } } } },
    });
    mockGetHighestTierSubscription.mockResolvedValue({ tier: 'silver' });
    mockDbRead.challenge.count.mockResolvedValue(3);
    await expect(assertUnderActiveChallengeLimit(USER_ID)).resolves.toEqual({
      limit: 4,
      activeCount: 3,
    });

    mockDbRead.challenge.count.mockResolvedValue(4);
    await expect(assertUnderActiveChallengeLimit(USER_ID)).rejects.toThrow(
      // The override's byTier replaces the code one whole: only silver has a rule now.
      'limit of 4 challenges running at once for your membership tier (Free and Founder and Bronze and Gold 1, Silver 4).'
    );
  });
});

// Crucibles share the challenge limits, counted on their own rows: the running count filters on
// status, the daily count does not.
const crucibleCounts = ({ daily, active }: { daily: number; active: number }) =>
  mockDbRead.crucible.count.mockImplementation(async ({ where }: { where: object }) =>
    'status' in where ? active : daily
  );

describe('assertCanCreateCrucible', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGoodStanding();
  });

  it('refuses at the daily limit with a 429 naming challenges.daily', async () => {
    crucibleCounts({ daily: CHALLENGE_CREATE_DAILY_LIMIT, active: 0 });
    mockDbRead.crucible.findFirst.mockResolvedValue({ createdAt: new Date(Date.now() - 60_000) });
    const error = await assertCanCreateCrucible(USER_ID).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: expect.stringMatching(/at most 5 crucibles in any 24 hours/),
    });
    expect(rateLimitMetaOf(error)).toMatchObject({ id: 'challenges.daily', limit: 5, used: 5 });
  });

  it('refuses at the running-at-once limit with a 429 naming challenges.active', async () => {
    mockGetHighestTierSubscription.mockResolvedValue({ tier: 'silver' });
    crucibleCounts({ daily: 0, active: 3 });
    const error = await assertCanCreateCrucible(USER_ID).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: expect.stringMatching(/limit of 3 crucibles running at once/),
    });
    expect(rateLimitMetaOf(error)).toMatchObject({ id: 'challenges.active', limit: 3, used: 3 });
  });

  it('control: under both limits it passes', async () => {
    crucibleCounts({ daily: 0, active: 0 });
    await expect(assertCanCreateCrucible(USER_ID)).resolves.toBeUndefined();
  });
});
