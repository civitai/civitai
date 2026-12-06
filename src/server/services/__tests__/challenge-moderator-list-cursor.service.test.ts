import type { Prisma } from '@prisma/client';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
const mockDbRead = dbMock.dbRead;

// getModeratorChallenges: the keyset cursor must follow ORDER BY startsAt DESC, id DESC.
// Mocking shape mirrors challenge-my-challenges-scope.service.test.ts.
const { mockHiddenUsersGetCached, mockBlockedByUsersGetCached, mockBlockedUsersGetCached } =
  vi.hoisted(() => ({
    mockHiddenUsersGetCached: vi.fn(() => [] as { id: number }[]),
    mockBlockedByUsersGetCached: vi.fn(() => [] as { id: number }[]),
    mockBlockedUsersGetCached: vi.fn(() => [] as { id: number }[]),
  }));

vi.mock('~/server/services/user-preferences.service', () => ({
  HiddenUsers: { getCached: mockHiddenUsersGetCached },
  BlockedByUsers: { getCached: mockBlockedByUsersGetCached },
  BlockedUsers: { getCached: mockBlockedUsersGetCached },
}));

vi.mock('~/server/services/buzz.service', () => ({
  createBuzzTransaction: vi.fn(),
  createBuzzTransactionMany: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/daily-challenge.utils', () => ({
  getChallengeConfig: vi.fn(() => ({
    reviewMeTagId: 301770,
    judgedTagId: 299729,
    maxScoredPerUser: 5,
    reviewAmount: { min: 6, max: 12 },
  })),
  setChallengeConfig: vi.fn(),
  deriveChallengeNsfwLevel: vi.fn(() => 1),
  getJudgingConfig: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/challenge-helpers', () => ({
  getChallengeById: vi.fn(),
  getChallengeWinners: vi.fn(() => []),
  closeChallengeCollection: vi.fn(),
  createChallengeWinner: vi.fn(),
}));

vi.mock('~/server/games/daily-challenge/generative-content', () => ({
  generateWinners: vi.fn(),
}));

vi.mock('~/server/jobs/daily-challenge-processing', () => ({
  getJudgedEntries: vi.fn(),
}));

vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
}));

vi.mock('~/server/services/image.service', () => ({
  createImage: vi.fn(),
  imagesForModelVersionsCache: { bust: vi.fn(), fetch: vi.fn(() => ({})) },
}));

vi.mock('~/server/services/user.service', () => ({
  getCosmeticsForUsers: vi.fn(() => ({})),
  getProfilePicturesForUsers: vi.fn(() => ({})),
  amIBlockedByUser: vi.fn(),
}));

vi.mock('~/server/services/notification.service', () => ({
  createNotification: vi.fn(),
}));

vi.mock('~/server/services/challenge-eligibility.service', () => ({
  assertCanCreateUserChallenge: vi.fn(),
  assertUserInGoodStanding: vi.fn(),
  assertUserAccountInGoodStanding: vi.fn(),
}));

vi.mock('~/server/services/challenge-category.service', () => ({
  resolveJudgingCategories: vi.fn(() => []),
}));

vi.mock('~/server/services/challenge-judge.service', () => ({
  getUserSelectableJudges: vi.fn(() => []),
}));

vi.mock('~/server/services/text-moderation.service', () => ({
  submitTextModeration: vi.fn(),
}));

vi.mock('~/utils/errorHandling', () => ({
  withRetries: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('~/utils/logging', () => ({
  createLogger: vi.fn(() => vi.fn()),
}));

const { getModeratorChallenges } = await import('~/server/services/challenge.service');

// Duck-typed Prisma.Sql detection — see challenge-feed-block-exclusion.service.test.ts for why
// `instanceof Prisma.Sql` isn't available at runtime.
function isSqlLike(x: unknown): x is Prisma.Sql {
  return (
    typeof x === 'object' &&
    x !== null &&
    Array.isArray((x as { values?: unknown }).values) &&
    Array.isArray((x as { strings?: unknown }).strings) &&
    typeof (x as { text?: unknown }).text === 'string'
  );
}

function capturedSql(): string {
  const call = mockDbRead.$queryRaw.mock.calls[0];
  if (!call) throw new Error('dbRead.$queryRaw was not called');
  return call
    .filter(isSqlLike)
    .map((s) => s.text)
    .join(' ');
}

describe('getModeratorChallenges — keyset cursor', () => {
  const row = (id: number, startsAt: string) => ({ id, startsAt: new Date(startsAt) });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns a composite startsAt:id cursor for the first row of the next page', async () => {
    mockDbRead.$queryRaw.mockResolvedValue([
      row(5, '2026-03-02T00:00:00.000Z'),
      row(9, '2026-03-01T00:00:00.000Z'),
    ]);
    const res = await getModeratorChallenges({ limit: 1 } as never);
    expect(res.nextCursor).toBe('2026-03-01T00:00:00.000Z:9');
  });

  it('filters on startsAt then id, matching ORDER BY startsAt DESC, id DESC', async () => {
    mockDbRead.$queryRaw.mockResolvedValue([]);
    await getModeratorChallenges({ limit: 30, cursor: '2026-03-01T00:00:00.000Z:9' } as never);
    const text = capturedSql().replace(/\$\d+/g, '$?').replace(/\s+/g, ' ');
    expect(text).toContain('c."startsAt" < $? OR (c."startsAt" = $? AND c.id <= $?)');
    expect(text).not.toContain('c.id < $?');
    const call = mockDbRead.$queryRaw.mock.calls[0];
    const values = call.filter(isSqlLike).flatMap((s) => s.values);
    expect(values).toContain(9);
  });
});
