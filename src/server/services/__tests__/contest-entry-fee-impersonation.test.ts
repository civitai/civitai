import { readFileSync } from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';

/**
 * A user-challenge entry fee spends the entrant's Buzz, so an impersonated session may not pay one.
 * The refusal sits in `validateContestCollectionEntry`, which every entry path (collection saves,
 * addSimpleImagePost, post.update) calls before it writes, and it fires only when a fee would
 * actually be charged: a free entry, or an entry with no images, still goes through.
 *
 * Module-load scaffold mirrors user-challenge-flag-gate.test.ts.
 */

const COLLECTION_ID = 100;
const USER_ID = 5;
const IMAGE_ID = 9001;

const { mockChargeEntryFees } = vi.hoisted(() => ({ mockChargeEntryFees: vi.fn() }));

// `validateContestCollectionEntry` writes nothing; the entry-fee charge (the one side effect) is
// stubbed below. Its challenge lookups read the primary — which client each one uses is pinned by
// challenge-entry-gates-read-primary.test.ts, not here.
const mockDbRead = dbMock.dbRead;
const mockChallengeFindFirst = dbMock.dbWrite.challenge.findFirst;

// `~/server/redis/client` is covered by the canonical mock registered in src/__tests__/setup.ts,
// which also supplies the REAL REDIS_*_KEYS tables in place of the placeholder proxy that used to
// answer every key lookup here. Nothing in this file asserts a key.
vi.mock('~/server/events/points/hooks', () => ({
  onStorySparked: vi.fn(),
  onStorySparkLost: vi.fn(),
  onStorySparkPostsHidden: vi.fn(),
  onStorySparkPostsRestored: vi.fn(),
}));
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('@civitai/db', () => ({
  createLagTracker: vi.fn(() => ({})),
  loadDbEnv: vi.fn(() => ({})),
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbReadLong: {}, pgDbRead: {}, pgDbWrite: {} }));
vi.mock('~/server/db/datapacketDb', () => ({ datapacketDbRead: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  preventReplicationLag: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({}));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/redis/caches', () => ({
  tagIdsForImagesCache: {},
  userCollectionCountCache: {},
}));
vi.mock('~/server/services/article.service', () => ({ getArticles: vi.fn() }));
vi.mock('~/server/services/home-block-cache.service', () => ({ homeBlockCacheBust: vi.fn() }));
vi.mock('~/server/services/image.service', () => ({
  getAllImages: vi.fn(),
  enqueueImageIngestion: vi.fn(),
}));
vi.mock('~/server/services/model.service', () => ({
  getModelsWithVersions: vi.fn(),
  bustFeaturedModelsCache: vi.fn(),
  getModelsWithImagesAndModelVersions: vi.fn(),
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/server/services/orchestrator/models', () => ({ bustOrchestratorModelCache: vi.fn() }));
vi.mock('~/server/services/post.service', () => ({ getPostsInfinite: vi.fn() }));
vi.mock('~/server/games/daily-challenge/challenge-funding', () => ({
  chargeEntryFees: mockChargeEntryFees,
}));
vi.mock('~/server/services/user.service', () => ({ amIBlockedByUser: vi.fn(async () => false) }));

const { validateContestCollectionEntry } = await import('~/server/services/collection.service');

const MODERATOR_ID = 1;

// Three distinct challenge lookups run here: the impersonation refusal (filters entryFee > 0),
// the fee charge (source=User, status=Active), and the flag/timing gates (source only).
function wireChallenges({ entryFee }: { entryFee: number | null }) {
  mockChallengeFindFirst.mockImplementation(
    async ({ where }: { where: Record<string, unknown> }) => {
      if (entryFee == null) return null;
      if ('entryFee' in where) return entryFee > 0 ? { id: 1 } : null;
      if (where.source === 'User' && where.status === 'Active')
        return { id: 1, entryFee, buzzType: 'yellow' };
      if (where.source === 'User' && !('createdById' in where))
        return { id: 1, status: 'Active', createdById: 999 };
      return null;
    }
  );
}

const entry = (overrides: Record<string, unknown>) =>
  validateContestCollectionEntry({
    collectionId: COLLECTION_ID,
    userId: USER_ID,
    imageIds: [IMAGE_ID],
    metadata: {},
    canAccessUserChallenges: true,
    ...overrides,
  } as Parameters<typeof validateContestCollectionEntry>[0]);

beforeEach(() => {
  vi.clearAllMocks();
  mockDbRead.user.findUnique.mockResolvedValue({ id: USER_ID, meta: {} });
  mockDbRead.$queryRaw.mockResolvedValue([]);
  mockDbRead.collection.findMany.mockResolvedValue([]);
  mockChargeEntryFees.mockResolvedValue({ paidImageIds: [IMAGE_ID], unpaidImageIds: [] });
});

// Every entry path passes the session's impersonator. The argument is required, so a caller cannot
// omit it, but it could pass a literal; these files have exactly these call sites.
describe('entry paths pass the real impersonator', () => {
  const sites = (file: string) =>
    readFileSync(path.join(process.cwd(), 'src/server/controllers', file), 'utf8').match(
      /impersonatedBy: [^\n,]+/g
    ) ?? [];

  it.each([
    ['collection.controller.ts', 5],
    ['post.controller.ts', 3],
  ])('%s', (file, count) => {
    expect(sites(file)).toEqual(Array(count).fill('impersonatedBy: ctx.impersonatedBy'));
  });
});

describe('contest entry fee while impersonating', () => {
  it('refuses a fee-charging entry before anything is charged', async () => {
    wireChallenges({ entryFee: 50 });

    await expect(entry({ impersonatedBy: MODERATOR_ID })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
    });
    expect(mockChargeEntryFees).not.toHaveBeenCalled();
    // The refusal must look for exactly the challenge the charge would bill: a wider filter refuses
    // free entries, a narrower one lets a fee through.
    expect(mockChallengeFindFirst).toHaveBeenCalledWith({
      where: { collectionId: COLLECTION_ID, source: 'User', status: 'Active', entryFee: { gt: 0 } },
      select: { id: true },
    });
  });

  it('control: the same entry signed in directly is charged', async () => {
    wireChallenges({ entryFee: 50 });

    await expect(entry({ impersonatedBy: null })).resolves.toBeUndefined();
    expect(mockChargeEntryFees).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, imageIds: [IMAGE_ID], entryFee: 50 })
    );
  });

  it('lets a free user-challenge entry through while impersonating', async () => {
    wireChallenges({ entryFee: 0 });

    await expect(entry({ impersonatedBy: MODERATOR_ID })).resolves.toBeUndefined();
  });

  it('lets an ordinary contest entry through while impersonating', async () => {
    wireChallenges({ entryFee: null });

    await expect(entry({ impersonatedBy: MODERATOR_ID })).resolves.toBeUndefined();
  });

  it('lets an entry with no images through, since fees are charged per image', async () => {
    wireChallenges({ entryFee: 50 });

    await expect(
      entry({ impersonatedBy: MODERATOR_ID, imageIds: [], articleIds: [7] })
    ).resolves.toBeUndefined();
  });
});
