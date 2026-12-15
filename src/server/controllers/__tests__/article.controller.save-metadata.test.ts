import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { useTxClients } from '~/__tests__/tx-client';
import type * as BlocklistService from '~/server/services/blocklist.service';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as RedisCaches from '~/server/redis/caches';
import type * as SystemCache from '~/server/services/system-cache';
import type * as TextModerationService from '~/server/services/text-moderation.service';
import type * as TextScanRoute from '~/server/services/text-scan/route';

vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/text-moderation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TextModerationService>()),
  submitTextModeration: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/text-scan/route', async (importOriginal) => ({
  ...(await importOriginal<typeof TextScanRoute>()),
  submitTextModerationOrScan: vi.fn(async () => ({ id: 'wf' })),
}));
vi.mock('~/server/notifications/client', () => ({
  notifications: { createNotification: vi.fn(async () => undefined) },
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  preventReplicationLag: vi.fn(async () => undefined),
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof RedisCaches>();
  return {
    ...actual,
    userArticleCountCache: {
      ...actual.userArticleCountCache,
      refresh: vi.fn(async () => undefined),
    },
  };
});
// The handler's adminOnly-category check reads the system cache, which throws without redis.
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getCategoryTags: async () => [],
}));

import { upsertArticleHandler } from '../article.controller';
import { ArticleStatus } from '~/shared/utils/prisma/enums';

const ARTICLE = 21;
const AUTHOR = 7;
const MODERATOR = 99;
const record = {
  unpublishedReason: 'made-up-reason',
  customMessage: 'note',
  unpublishedBy: MODERATOR,
};
const takenDown = {
  id: ARTICLE,
  title: 'Title',
  cover: null,
  coverId: null,
  userId: AUTHOR,
  publishedAt: null,
  status: ArticleStatus.UnpublishedViolation,
  nsfwLevel: 1,
  userNsfwLevel: 1,
  moderatorNsfwLevel: null,
  lockedProperties: [],
  metadata: record,
  content: '<p>Body</p>',
};

const save = (user: { id: number; isModerator: boolean }) =>
  upsertArticleHandler({
    input: { id: ARTICLE, title: 'Title', content: '<p>Body</p>' } as never,
    ctx: {
      user,
      features: {},
      req: undefined,
      track: { article: vi.fn(async () => undefined) },
    } as never,
  });

beforeEach(() => {
  vi.clearAllMocks();
  useTxClients();
  dbMock.dbWrite.$executeRaw.mockResolvedValue(1 as never);
  dbMock.dbWrite.accessToken.findMany.mockResolvedValue([]);
  dbMock.dbRead.article.findUnique.mockResolvedValue(takenDown as never);
  dbMock.dbWrite.article.findUnique.mockResolvedValue(takenDown as never);
  dbMock.dbWrite.article.findFirst.mockResolvedValue(takenDown as never);
  dbMock.dbWrite.article.update.mockResolvedValue({ ...takenDown, tags: [] } as never);
});

describe('saving an article a moderator took down', () => {
  it('answers its author with only what the banner renders', async () => {
    const saved = await save({ id: AUTHOR, isModerator: false });
    expect(saved.metadata).toEqual({ unpublishedReason: 'terms-of-service' });
  });

  it('answers a moderator with the whole record', async () => {
    const saved = await save({ id: MODERATOR, isModerator: true });
    expect(saved.metadata).toEqual(record);
  });
});
