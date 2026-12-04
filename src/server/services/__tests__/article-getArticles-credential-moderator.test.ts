import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CosmeticService from '~/server/services/cosmetic.service';
import { dbMock } from '~/__tests__/mocks/db.mock';

vi.mock('~/server/services/cosmetic.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CosmeticService>()),
  getEventDecorationsForEntity: vi.fn(async () => ({})),
  getCosmeticsForEntity: vi.fn(async () => ({})),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getCategoryTags: async () => [],
}));

import { ArticleSort } from '~/server/common/enums';
import { getArticles } from '~/server/services/article.service';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';

/**
 * getArticles takes its moderator view from `asModerator` (the request's credential), never from
 * `sessionUser.isModerator`: a moderator user on a credential that grants no moderator view lists
 * what a plain user does. Each case is red when its gate reads `sessionUser.isModerator`, with an
 * `asModerator: true` control beside it.
 */

const AUTHOR = 10;
const STAFF_ON_KEY = 20;
const COVER = 100;

const row = {
  id: 1,
  userId: AUTHOR,
  availability: 'Public',
  cover: 'cover-key',
  storedCoverId: COVER,
  coverId: COVER,
  cursorV: 1,
  tags: [],
  userCosmetics: [],
  user: { id: AUTHOR, username: 'author', profilePictureId: null },
};

const coverImage = (overrides: Record<string, unknown> = {}) => ({
  id: COVER,
  userId: AUTHOR,
  url: 'cover-key',
  nsfwLevel: 4,
  minor: false,
  modelRestricted: false,
  ingestion: 'Scanned',
  needsReview: null,
  blockedFor: null,
  tags: [],
  ...overrides,
});

async function list(
  asModerator: boolean,
  { rowOverrides = {}, cover = coverImage(), input = {} } = {}
) {
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw
    .mockResolvedValueOnce([{ ...row, ...rowOverrides }])
    .mockResolvedValue([]);
  dbMock.dbRead.image.findMany.mockResolvedValue([cover] as never);
  const { items } = await getArticles({
    limit: 10,
    sort: ArticleSort.Newest,
    period: MetricTimeframe.AllTime,
    sessionUser: { id: STAFF_ON_KEY, isModerator: true },
    asModerator,
    ...input,
  } as never);
  return items as Array<{ cover: string | null; coverImage?: unknown }>;
}

/** The text of the feed query getArticles sent, with `?` for each bound value. */
function feedQueryText() {
  const [strings, ...values] = dbMock.dbRead.$queryRaw.mock.calls[0] as unknown as [
    TemplateStringsArray,
    ...unknown[]
  ];
  return Prisma.sql(strings, ...values).sql;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('getArticles reads moderator rights from the credential, not sessionUser', () => {
  it('🔴 hides a minor-flagged mature cover from a moderator on a scoped key', async () => {
    const [item] = await list(false, { cover: coverImage({ minor: true }) });
    expect(item.cover).toBeNull();
  });

  it('serves it to a moderator credential (control)', async () => {
    const [item] = await list(true, { cover: coverImage({ minor: true }) });
    expect(item.cover).toBe('cover-key');
  });

  it('🔴 drops a private article a moderator on a scoped key does not own', async () => {
    const items = await list(false, {
      rowOverrides: { availability: 'Private' },
      input: { ids: [1] },
    });
    expect(items).toHaveLength(0);
  });

  it('lists it for a moderator credential (control)', async () => {
    const items = await list(true, {
      rowOverrides: { availability: 'Private' },
      input: { ids: [1] },
    });
    expect(items).toHaveLength(1);
  });

  it('🔴 serves no review-held cover to a moderator on a scoped key', async () => {
    const [item] = await list(false, { cover: coverImage({ nsfwLevel: 1, needsReview: 'poi' }) });
    expect(item.coverImage).toBeUndefined();
  });

  it('serves it to a moderator credential (control)', async () => {
    const [item] = await list(true, { cover: coverImage({ nsfwLevel: 1, needsReview: 'poi' }) });
    expect(item.coverImage).toMatchObject({ id: COVER });
  });

  it('🔴 limits pending unrated articles to their author for a moderator on a scoped key', async () => {
    await list(false, { input: { pending: true, browsingLevel: 1 } });
    expect(feedQueryText()).toMatch(/a\."nsfwLevel" = 0 AND a\."userId" = \?/);
  });

  it('lists every pending unrated article for a moderator credential (control)', async () => {
    await list(true, { input: { pending: true, browsingLevel: 1 } });
    expect(feedQueryText()).not.toMatch(/a\."nsfwLevel" = 0 AND a\."userId"/);
    expect(feedQueryText()).toMatch(/OR a\."nsfwLevel" = 0\)/);
  });

  it('🔴 lists only published, scanned articles for a moderator on a scoped key', async () => {
    await list(false);
    expect(feedQueryText()).toMatch(/a\."status" = \?::"ArticleStatus"/);
    expect(feedQueryText()).toMatch(/a\."ingestion" = 'Scanned'/);
  });

  it('lists drafts and unscanned articles for a moderator credential (control)', async () => {
    await list(true);
    expect(feedQueryText()).not.toMatch(/a\."status" = \?::"ArticleStatus"/);
    expect(feedQueryText()).not.toMatch(/a\."ingestion" = 'Scanned'/);
  });

  it('🔴 keeps the published filter under includeDrafts for a moderator on a scoped key', async () => {
    await list(false, { input: { includeDrafts: true, ids: [1] } });
    expect(feedQueryText()).toMatch(/a\."publishedAt" IS NOT NULL/);
  });

  it('drops it under includeDrafts for a moderator credential (control)', async () => {
    await list(true, { input: { includeDrafts: true, ids: [1] } });
    expect(feedQueryText()).not.toMatch(/a\."publishedAt" IS NOT NULL/);
  });
});
