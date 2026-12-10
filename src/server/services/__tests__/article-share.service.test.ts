import { readFileSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ArticleService from '~/server/services/article.service';
import type * as TextScanRoute from '~/server/services/text-scan/route';
import type * as UserService from '~/server/services/user.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

vi.mock('~/server/services/article.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ArticleService>()),
  updateArticleImageScanStatus: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/text-scan/route', async (importOriginal) => ({
  ...(await importOriginal<typeof TextScanRoute>()),
  submitTextModerationOrScan: vi.fn(async () => ({ id: 'wf' })),
}));
vi.mock('~/server/services/user.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserService>()),
  amIBlockedByUser: vi.fn(async () => false),
}));

import { hashAccessToken } from '~/server/services/access-token.service';
import {
  articleShareCookieName,
  sharedArticleTextHash,
} from '~/server/services/article-share.helpers';
import { commentSurface } from '~/server/services/commentv3/surfaces';
import {
  createArticleShareLink,
  getArticleByShareToken,
  getArticleShareLinks,
  revokeArticleShareLink,
} from '~/server/services/article-share.service';
import { submitTextModerationOrScan } from '~/server/services/text-scan/route';
import { sysRedis } from '~/server/redis/client';
import { updateArticleImageScanStatus } from '~/server/services/article.service';
import { amIBlockedByUser } from '~/server/services/user.service';
import {
  ArticleIngestionStatus,
  ArticleStatus,
  EntityModerationStatus,
} from '~/shared/utils/prisma/enums';

const AUTHOR = 10;
const STRANGER = 20;
const ARTICLE = 1;
const OTHER_ARTICLE = 2;
const TOKEN = 'a'.repeat(43);
const DAY = 24 * 60 * 60 * 1000;

const tokenRow = (over: Record<string, unknown> = {}) => ({
  id: 7,
  resourceType: 'Article',
  resourceId: ARTICLE,
  createdById: AUTHOR,
  createdAt: new Date(),
  expiresAt: new Date(Date.now() + DAY),
  revokedAt: null,
  ...over,
});

type ArticleOver = Record<string, unknown> & { user?: Record<string, unknown> };
const articles = (over: ArticleOver = {}) => {
  const { user, ...rest } = over;
  const base = (id: number) => ({
    id,
    title: `Article ${id}`,
    content: '<p>Body</p>',
    nsfwLevel: 1,
    updatedAt: new Date(),
    userId: AUTHOR,
    status: ArticleStatus.Draft,
    ingestion: ArticleIngestionStatus.Scanned,
    coverImage: null,
    user: {
      id: AUTHOR,
      username: 'author',
      bannedAt: null,
      muted: false,
      deletedAt: null,
      ...user,
    },
    ...(id === ARTICLE ? rest : {}),
  });
  // Answers whichever id the code asks for, so reading the wrong article shows up as its title. An
  // image read without `minor` comes back without it, so a select that drops the flag fails here.
  type ImageSelect = { select?: { minor?: boolean } } | undefined;
  const asSelected = (image: unknown, select: ImageSelect) => {
    if (!image || select?.select?.minor) return image;
    const { minor: _minor, ...unflagged } = image as { minor?: boolean };
    return unflagged;
  };
  dbMock.dbWrite.article.findUnique.mockImplementation((async ({
    where,
    select,
  }: {
    where: { id: number };
    select?: { coverImage?: ImageSelect; bannerImage?: ImageSelect; availability?: boolean };
  }) => {
    const { availability, ...row } = base(where.id) as Record<string, unknown>;
    return {
      ...row,
      ...(select?.availability ? { availability } : {}),
      coverImage: asSelected(row.coverImage, select?.coverImage),
      bannerImage: asSelected(row.bannerImage, select?.bannerImage),
    };
  }) as never);
};

const read = (viewerId?: number, articleId = ARTICLE) =>
  getArticleByShareToken({ articleId, shareToken: TOKEN, viewerId });

/** The check the shared read requires, as the share flow records it. */
const shareCheck = (over: Record<string, unknown> = {}) =>
  dbMock.dbWrite.articleShareCheck.findUnique.mockResolvedValue({
    workflowId: 'wf',
    textHash: sharedArticleTextHash({ title: `Article ${ARTICLE}`, content: '<p>Body</p>' }),
    ...over,
  } as never);

/** The text check as the read and the share create see it. */
const textCheck = (over: Record<string, unknown> = {}) =>
  dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue({
    status: EntityModerationStatus.Succeeded,
    blocked: false,
    workflowId: 'wf',
    triggeredLabels: [],
    result: null,
    updatedAt: new Date(Date.now() + 1000),
    ...over,
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(tokenRow() as never);
  articles();
  textCheck();
  shareCheck();
});

describe('getArticleByShareToken', () => {
  it('opens the draft the token was made for', async () => {
    const result = await read();
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && result.article.title).toBe(`Article ${ARTICLE}`);
    expect(dbMock.dbWrite.accessToken.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tokenHash: hashAccessToken(TOKEN) } })
    );
  });

  it('opens only the article the token names, never another', async () => {
    // The token is for ARTICLE; a request for OTHER_ARTICLE carrying it gets nothing.
    expect(await read(undefined, OTHER_ARTICLE)).toEqual({ status: 'unavailable' });
  });

  it('refuses a request that carries no token', async () => {
    expect(await getArticleByShareToken({ articleId: ARTICLE, shareToken: undefined })).toEqual({
      status: 'unavailable',
    });
    expect(dbMock.dbWrite.accessToken.findUnique).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown', null],
    ['expired', tokenRow({ expiresAt: new Date(Date.now() - 1000) })],
    ['revoked', tokenRow({ revokedAt: new Date() })],
    ['for another kind of resource', tokenRow({ resourceType: 'Model' })],
  ])('refuses a token that is %s', async (_, row) => {
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(row as never);
    expect(await read()).toEqual({ status: 'unavailable' });
  });

  it.each([
    ['a draft', ArticleStatus.Draft],
    ['a published article', ArticleStatus.Published],
  ])('follows the article availability rule for %s', async (_, status) => {
    articles({ status, availability: 'Private' });
    expect(await read()).toEqual({ status: 'unavailable' });
  });

  it('opens a draft by its link', async () => {
    articles({ availability: 'Public' });
    expect((await read()).status).toBe('ok');
  });

  it('sends a published article to its public page instead of serving the draft view', async () => {
    articles({ status: ArticleStatus.Published });
    expect(await read()).toEqual({ status: 'published', url: `/articles/${ARTICLE}/article-1` });
  });

  it.each([ArticleStatus.UnpublishedViolation, ArticleStatus.Processing])(
    'refuses an article in %s',
    async (status) => {
      articles({ status });
      expect(await read()).toEqual({ status: 'unavailable' });
    }
  );

  it('opens an article the author unpublished', async () => {
    articles({ status: ArticleStatus.Unpublished });
    expect((await read()).status).toBe('ok');
  });

  it.each([
    [ArticleIngestionStatus.Pending, 'checking'],
    [ArticleIngestionStatus.Rescan, 'checking'],
    [ArticleIngestionStatus.Error, 'unavailable'],
    [ArticleIngestionStatus.Blocked, 'unavailable'],
  ])('does not show a draft whose checks are %s', async (ingestion, status) => {
    articles({ ingestion });
    expect(await read()).toEqual({ status });
  });

  it.each([
    ['banned', { bannedAt: new Date() }],
    ['muted', { muted: true }],
    ['deleted', { deletedAt: new Date() }],
  ])('refuses when the author is %s', async (_, user) => {
    articles({ user });
    expect(await read()).toEqual({ status: 'unavailable' });
  });

  it('refuses once the article belongs to someone other than the link creator', async () => {
    articles({ userId: STRANGER });
    expect(await read()).toEqual({ status: 'unavailable' });
  });
});

describe('getArticleByShareToken: the text check', () => {
  it.each([
    ['still pending', { status: EntityModerationStatus.Pending }, 'checking'],
    ['missing', null, 'checking'],
    ['failed', { status: EntityModerationStatus.Failed }, 'checking'],
    ['blocked', { blocked: true }, 'unavailable'],
  ])(
    'does not show text whose check is %s, even when ingestion reads Scanned',
    async (_, check, status) => {
      if (check === null) dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(null);
      else textCheck(check);
      expect(await read()).toEqual({ status });
    }
  );

  // A passed check is not enough while a hold on the text is open: the link must answer exactly
  // as a revoked one does, saying nothing of why.
  const holds = (rows: { status: string; textHash?: string; meta?: unknown }[]) =>
    dbMock.dbWrite.textScanHold.findMany.mockImplementationOnce((async ({
      where,
    }: {
      where: Record<string, unknown>;
    }) =>
      where.entityType === 'Article' && where.entityId === ARTICLE
        ? rows.map((row) => ({ textHash: 'scanned', meta: null, ...row }))
        : []) as never);
  const flagged = () => textCheck({ triggeredLabels: ['csam'], result: { textHash: 'scanned' } });

  it('refuses while a hold on this article awaits a decision, though its check passed', async () => {
    holds([{ status: 'Pending' }]);
    expect(await read()).toEqual({ status: 'unavailable' });
    // Read in the same snapshot as the article and its verdict, not as a later lookup.
    expect(dbMock.dbWrite.$transaction).toHaveBeenCalledWith(
      [expect.anything(), expect.anything(), expect.anything(), expect.anything()],
      { isolationLevel: 'RepeatableRead' }
    );
  });

  // The verdict is recorded before its hold is written, so the verdict alone must bar the read.
  it.each([
    ['before its hold is written', []],
    ['when the hold dismissed was for other text', [{ status: 'Dismissed', textHash: 'older' }]],
    [
      'when the dismissed hold was superseded, not ruled on',
      [{ status: 'Dismissed', meta: { decision: 'superseded' } }],
    ],
  ])('refuses text whose verdict raises a hold, %s', async (_, rows) => {
    flagged();
    holds(rows);
    expect(await read()).toEqual({ status: 'unavailable' });
  });

  // Barred with no hold to rule on, only a rescan can raise one; reads must still start it.
  it('runs the check again when the verdict that bars the read failed', async () => {
    textCheck({
      status: EntityModerationStatus.Failed,
      triggeredLabels: ['csam'],
      result: { textHash: 'scanned' },
    });
    holds([]);
    expect(await read()).toEqual({ status: 'unavailable' });
    expect(submitTextModerationOrScan).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: ARTICLE, force: true })
    );
  });

  it('opens it once a moderator dismissed the hold for this text', async () => {
    flagged();
    holds([{ status: 'Dismissed' }]);
    expect((await read()).status).toBe('ok');
  });

  it.each([
    ['no check on record', null],
    ['a check for other text', { textHash: 'other' }],
    ['a different check than the verdict on record', { workflowId: 'older' }],
  ])('waits when the share flow has %s', async (_, over) => {
    if (over === null) dbMock.dbWrite.articleShareCheck.findUnique.mockResolvedValue(null);
    else shareCheck(over);
    expect(await read()).toEqual({ status: 'checking' });
  });

  it('waits when the recorded check was voided by a save, whatever the verdict row holds', async () => {
    shareCheck({ workflowId: null });
    textCheck({ workflowId: null });
    expect(await read()).toEqual({ status: 'checking' });
  });

  it('runs the share check again when another check replaced the recorded one', async () => {
    shareCheck({ workflowId: 'older' });
    expect(await read()).toEqual({ status: 'checking' });
    expect(submitTextModerationOrScan).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: ARTICLE, force: true })
    );
  });

  it('does not run it again while a check is in flight', async () => {
    shareCheck({ workflowId: 'older' });
    textCheck({ status: EntityModerationStatus.Pending });
    await read();
    expect(submitTextModerationOrScan).not.toHaveBeenCalled();
  });

  it('runs it at most once per window, however many reads arrive', async () => {
    shareCheck({ workflowId: 'older' });
    vi.mocked(sysRedis.set)
      .mockResolvedValueOnce('OK' as never)
      .mockResolvedValue(null as never);
    await read();
    await read();
    expect(submitTextModerationOrScan).toHaveBeenCalledTimes(1);
  });

  it('needs no text check for an article with no text', async () => {
    articles({ title: '', content: null });
    dbMock.dbWrite.entityModeration.findUnique.mockResolvedValue(null);
    expect((await read()).status).toBe('ok');
  });
});

describe('getArticleByShareToken: cover and viewer', () => {
  const cover = (over: Record<string, unknown>) => ({
    id: 5,
    url: 'u',
    nsfwLevel: 1,
    ingestion: 'Scanned',
    needsReview: null,
    modelRestricted: false,
    meta: null,
    metadata: null,
    tags: [],
    ...over,
  });

  it.each([
    ['not scanned', { ingestion: 'Pending' }, false],
    ['awaiting review', { needsReview: 'minor' }, false],
    ['scanned and clear', {}, true],
  ])('shows a cover that is %s: %s', async (_, over, shown) => {
    articles({ coverImage: cover(over) });
    const result = await read();
    expect(result.status === 'ok' && !!result.article.coverImage).toBe(shown);
  });

  // The banner is its own field, under the same servable rule as the cover.
  it.each([
    ['not scanned', { ingestion: 'Pending' }, undefined],
    ['awaiting review', { needsReview: 'minor' }, undefined],
    ['scanned and clear', {}, 6],
  ])('returns a banner that is %s as bannerImage: %s', async (_, over, shownId) => {
    articles({ coverImage: null, bannerImage: cover({ id: 6, ...over }) });
    const result = await read();
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && result.article.bannerImage?.id).toBe(shownId);
    // The banner no longer stands in for the cover.
    expect(result.status === 'ok' && result.article.coverImage).toBeUndefined();
  });

  it('returns the cover and the banner without the rule keys in their metadata', async () => {
    const ruled = {
      width: 1,
      ruleId: 'rule-csam-1',
      ruleReason: 'csam hold',
      blockPublishedAppId: 7,
    };
    articles({
      coverImage: cover({ metadata: ruled }),
      bannerImage: cover({ id: 6, metadata: ruled }),
    });
    const result = await read();
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.article.coverImage).toMatchObject({ id: 5, metadata: { width: 1 } });
    expect(result.article.bannerImage).toMatchObject({ id: 6, metadata: { width: 1 } });
    expect(JSON.stringify([result.article.coverImage, result.article.bannerImage])).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  it('returns the cover and the banner each in its own field', async () => {
    articles({ coverImage: cover({}), bannerImage: cover({ id: 6 }) });
    const result = await read();
    expect(result.status === 'ok' && result.article.coverImage?.id).toBe(5);
    expect(result.status === 'ok' && result.article.bannerImage?.id).toBe(6);
  });

  it('returns no banner for an article without one, and the cover unchanged', async () => {
    articles({ coverImage: cover({}) });
    const result = await read();
    expect(result.status === 'ok' && result.article.coverImage?.id).toBe(5);
    expect(result.status === 'ok' && result.article.bannerImage).toBeUndefined();
  });

  it('🔴 returns no banner that its model withholds, and still returns the cover', async () => {
    dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
      strings.join('?').includes('JOIN "Post" p ON p.id = i."postId"')
        ? [{ id: 6 }]
        : []) as never);
    articles({ coverImage: cover({}), bannerImage: cover({ id: 6 }) });
    const result = await read();
    expect(result.status === 'ok' && result.article.bannerImage).toBeUndefined();
    expect(result.status === 'ok' && result.article.coverImage?.id).toBe(5);
  });

  it('🔴 shows no cover, and not the banner, when the cover is one its model withholds', async () => {
    dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) =>
      strings.join('?').includes('JOIN "Post" p ON p.id = i."postId"')
        ? [{ id: 5 }]
        : []) as never);
    articles({ coverImage: cover({}), bannerImage: cover({ id: 6 }) });
    const result = await read();
    expect(result.status).toBe('ok');
    expect(result.status === 'ok' && result.article.coverImage).toBeUndefined();
  });

  // A minor-flagged image the minor content rule restricts: never to a link holder.
  describe('a restricted minor cover or banner', () => {
    // No image is one its model withholds, whatever an earlier test answered.
    beforeEach(() => {
      dbMock.dbWrite.$queryRaw.mockResolvedValue([] as never);
    });

    it('🔴 shows no cover when the cover is a restricted minor image, and still the clear banner', async () => {
      articles({ coverImage: cover({ minor: true, nsfwLevel: 4 }), bannerImage: cover({ id: 6 }) });
      const result = await read();
      expect(result.status).toBe('ok');
      expect(result.status === 'ok' && result.article.coverImage).toBeUndefined();
      expect(result.status === 'ok' && result.article.bannerImage?.id).toBe(6);
    });

    it('🔴 shows no banner that is a restricted minor image', async () => {
      articles({ coverImage: null, bannerImage: cover({ id: 6, minor: true, nsfwLevel: 4 }) });
      const result = await read();
      expect(result.status).toBe('ok');
      expect(result.status === 'ok' && result.article.bannerImage).toBeUndefined();
    });

    it('shows a minor-flagged banner rated PG-13, without the flag (control)', async () => {
      articles({ coverImage: null, bannerImage: cover({ id: 6, minor: true, nsfwLevel: 2 }) });
      const result = await read();
      const shown = result.status === 'ok' ? result.article.bannerImage : undefined;
      expect(shown?.id).toBe(6);
      expect(shown).not.toHaveProperty('minor');
    });

    it.each([
      ['a minor-flagged cover rated PG-13', { minor: true, nsfwLevel: 2 }],
      ['an unflagged cover rated R', { minor: false, nsfwLevel: 4 }],
    ])('shows %s, without the flag (control)', async (_, over) => {
      articles({ coverImage: cover(over) });
      const result = await read();
      const shown = result.status === 'ok' ? result.article.coverImage : undefined;
      expect(shown?.id).toBe(5);
      expect(shown).not.toHaveProperty('minor');
    });
  });

  it('refuses a signed-in viewer the author has blocked', async () => {
    vi.mocked(amIBlockedByUser).mockResolvedValueOnce(true);
    expect(await read(STRANGER)).toEqual({ status: 'unavailable' });
  });

  it('shows the draft to a signed-in viewer the author has not blocked', async () => {
    expect((await read(STRANGER)).status).toBe('ok');
  });

  it('never hands the author account state to the viewer', async () => {
    const result = await read();
    expect(result.status === 'ok' && Object.keys(result.article.user)).not.toEqual(
      expect.arrayContaining(['bannedAt'])
    );
  });
});

describe('getArticleByShareToken: body images', () => {
  it('🔴 returns this article’s linked body images with the fields their guard reads', async () => {
    const linked = {
      id: 501,
      url: 'uuid-r',
      nsfwLevel: 4,
      userId: AUTHOR,
      hash: 'h',
      width: 8,
      height: 10,
    };
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      { image: { ...linked, ingestion: 'Scanned', modelRestricted: false } },
    ] as never);

    const result = await read();

    expect(result.status === 'ok' && result.article.contentImages).toEqual([linked]);
    expect(dbMock.dbWrite.imageConnection.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ entityId: ARTICLE, entityType: 'Article' }),
        select: {
          image: {
            select: expect.objectContaining({
              id: true,
              url: true,
              nsfwLevel: true,
              userId: true,
              hash: true,
              width: true,
              height: true,
            }),
          },
        },
      })
    );
  });

  it('🔴 leaves out body images only their owner and moderators may get', async () => {
    const uuid = (n: number) =>
      `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(
        n
      ).repeat(12)}`;
    const content =
      [1, 2, 3, 4, 5, 7, 8, 9]
        .map(
          (n) => `<img src="https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${uuid(n)}/x.jpeg">`
        )
        .join('') + `<edge-media url="${uuid(6)}" type="video"></edge-media>`;
    articles({ content });
    shareCheck({ textHash: sharedArticleTextHash({ title: `Article ${ARTICLE}`, content }) });
    const row = (id: number, extra: Record<string, unknown>) => ({
      image: {
        id,
        url: uuid(id),
        nsfwLevel: 1,
        userId: AUTHOR,
        hash: 'h',
        width: 8,
        height: 10,
        ingestion: 'Scanned',
        needsReview: null,
        tosViolation: false,
        modelRestricted: false,
        ...extra,
      },
    });
    const rows = [
      row(1, {}),
      row(2, { ingestion: 'Pending' }),
      row(3, { ingestion: 'Blocked' }),
      row(4, { needsReview: 'csam' }),
      row(5, { tosViolation: true }),
      // A minor-flagged image the minor content rule restricts; 8, rated the same unflagged, stays.
      row(7, { minor: true, nsfwLevel: 4 }),
      row(8, { minor: false, nsfwLevel: 4 }),
      row(9, { nsfwLevel: 4, modelRestricted: true }),
    ];
    // Only the fields the service selects come back, as from Prisma.
    dbMock.dbWrite.imageConnection.findMany.mockImplementation((async (args: any) => {
      const fields = Object.keys(args.select.image.select);
      return rows.map(({ image }) => ({
        image: Object.fromEntries(fields.map((field) => [field, (image as any)[field]])),
      }));
    }) as never);

    const result = await read(STRANGER);

    expect(result.status === 'ok' && result.article.contentImages.map((i) => i.id)).toEqual([1, 8]);
    const sent = JSON.stringify(result);
    expect(sent).toContain(uuid(1));
    expect(sent).toContain(uuid(8));
    for (const n of [2, 3, 4, 5, 6, 7, 9]) expect(sent).not.toContain(uuid(n));
    expect(sent).not.toContain('"minor"');
    expect(sent).not.toContain('"modelRestricted"');
    expect(sent).not.toContain('csam');
  });

  it("🔴 leaves out an image row the article isn't linked to, and a url with no row", async () => {
    const OTHERS_ROW = '88888888-aaaa-4bbb-8ccc-888888888888';
    const ROWLESS = '99999999-aaaa-4bbb-8ccc-999999999999';
    const OTHERS_LINKED = '77777777-aaaa-4bbb-8ccc-777777777777';
    const content =
      [OTHERS_ROW, ROWLESS, OTHERS_LINKED]
        .map((id) => `<img src="https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${id}/x.jpeg">`)
        .join('') + '<img src="https://example.com/pic.png">';
    articles({ content });
    shareCheck({ textHash: sharedArticleTextHash({ title: `Article ${ARTICLE}`, content }) });
    // Another user's row, linked to the article.
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      {
        image: {
          id: 70,
          url: OTHERS_LINKED,
          nsfwLevel: 1,
          userId: AUTHOR + 1,
          hash: 'h',
          width: 8,
          height: 10,
          ingestion: 'Scanned',
          needsReview: null,
          tosViolation: false,
          modelRestricted: false,
          minor: false,
        },
      },
    ] as never);
    dbMock.dbWrite.image.findMany.mockImplementation((async ({ where }: any) =>
      [OTHERS_ROW, OTHERS_LINKED]
        .filter((url) => where.OR[0].url.in.includes(url))
        .map((url) => ({ url }))) as never);

    const sent = JSON.stringify(await read(STRANGER));

    expect(sent).not.toContain(OTHERS_ROW);
    expect(sent).not.toContain(OTHERS_LINKED);
    // Changed in civitai/civitai#11366.
    expect(sent).not.toContain(ROWLESS);
    expect(sent).toContain('example.com/pic.png');
  });
});

describe('createArticleShareLink', () => {
  const create = (userId = AUTHOR) =>
    createArticleShareLink({ articleId: ARTICLE, expiresInDays: 7, userId });

  beforeEach(() => {
    dbMock.dbWrite.accessToken.count.mockResolvedValue(0);
    dbMock.dbWrite.accessToken.create.mockImplementation((async ({
      data,
    }: {
      data: Record<string, unknown>;
    }) => tokenRow(data)) as never);
  });

  it('stores only the hash of the token it returns, then sends the draft for checks', async () => {
    const { token } = await create();
    const stored = dbMock.dbWrite.accessToken.create.mock.calls[0][0].data;
    expect(stored.tokenHash).toBe(hashAccessToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);
    expect(submitTextModerationOrScan).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: ARTICLE, force: true })
    );
    expect(updateArticleImageScanStatus).toHaveBeenCalledWith([ARTICLE]);
    expect(dbMock.dbWrite.articleShareCheck.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          articleId: ARTICLE,
          workflowId: 'wf',
          textHash: sharedArticleTextHash({ title: `Article ${ARTICLE}`, content: '<p>Body</p>' }),
        }),
      })
    );
  });

  it('withdraws the link when the check comes back with no workflow to bind', async () => {
    vi.mocked(submitTextModerationOrScan).mockResolvedValueOnce(null);
    await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.articleShareCheck.upsert).not.toHaveBeenCalled();
  });

  it('withdraws the link when the check record was not reset by the submit', async () => {
    textCheck({ updatedAt: new Date(Date.now() - DAY) });
    await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.accessToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7, revokedAt: null } })
    );
  });

  it('refuses someone who does not own the article', async () => {
    await expect(create(STRANGER)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(dbMock.dbWrite.accessToken.create).not.toHaveBeenCalled();
  });

  it.each([ArticleStatus.Published, ArticleStatus.UnpublishedViolation])(
    'refuses an article in %s',
    async (status) => {
      articles({ status });
      await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(dbMock.dbWrite.accessToken.create).not.toHaveBeenCalled();
    }
  );

  it('refuses a draft that was published before its lock was taken', async () => {
    // The first read is the ownership check; the second is the one under the lock.
    dbMock.dbWrite.article.findUnique
      .mockResolvedValueOnce({ id: ARTICLE, userId: AUTHOR, status: ArticleStatus.Draft } as never)
      .mockResolvedValueOnce({ status: ArticleStatus.Published } as never);
    await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.accessToken.create).not.toHaveBeenCalled();
  });

  it('refuses a sixth active link', async () => {
    dbMock.dbWrite.accessToken.count.mockResolvedValue(5);
    await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.accessToken.create).not.toHaveBeenCalled();
  });

  it('withdraws the link when the checks cannot be started', async () => {
    vi.mocked(submitTextModerationOrScan).mockRejectedValueOnce(new Error('down'));
    await expect(create()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbWrite.accessToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 7 }) })
    );
  });
});

describe('revokeArticleShareLink', () => {
  beforeEach(() => {
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(tokenRow() as never);
  });

  it('refuses someone who neither made the link nor owns the article', async () => {
    await expect(revokeArticleShareLink({ id: 7, userId: STRANGER })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(dbMock.dbWrite.accessToken.updateMany).not.toHaveBeenCalled();
  });

  it('lets the current owner revoke a link someone else made', async () => {
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(tokenRow({ createdById: 99 }) as never);
    await revokeArticleShareLink({ id: 7, userId: AUTHOR });
    expect(dbMock.dbWrite.accessToken.updateMany).toHaveBeenCalled();
  });

  it('lets the author revoke whatever state the article is in', async () => {
    articles({ status: ArticleStatus.UnpublishedViolation });
    await revokeArticleShareLink({ id: 7, userId: AUTHOR });
    expect(dbMock.dbWrite.accessToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7, revokedAt: null } })
    );
  });
});

// Lives here, not in apps/moderator: an apps test reading a src/ file needs that file in the
// apps.yml paths filter, while this suite runs on every change.
describe('share-link lock key', () => {
  // The moderator restore and the main app serialise on this lock only while the key matches.
  it("is the same in the moderator app's restore", () => {
    const read = (rel: string) => readFileSync(path.resolve(__dirname, rel), 'utf8');
    const key = (source: string) => source.match(/ACCESS_TOKEN_LOCK_CLASS = (0x[0-9a-f]+)/)?.[1];
    const main = key(read('../access-token.service.ts'));
    expect(main).toBeDefined();
    expect(key(read('../../../../apps/moderator/src/lib/server/article-moderation.ts'))).toBe(main);
  });
});

describe('comments on a shared draft', () => {
  const MODERATOR = 30;
  const as = (
    userId: number | undefined,
    { cookie = true, isModerator = false }: { cookie?: boolean; isModerator?: boolean } = {}
  ) => ({
    user: userId ? { id: userId, isModerator } : undefined,
    req: { cookies: cookie ? { [articleShareCookieName(ARTICLE)]: TOKEN } : {} },
    cache: { skip: false, canCache: true, edgeTTL: 60, browserTTL: 60 },
  });
  // The controller runs this gate on every read and write (commentv3.write.test.ts pins create's call).
  const gate = async (ctx: ReturnType<typeof as>) =>
    commentSurface('article').assertVisible?.(ARTICLE, ctx as never);
  const status = (value: ArticleStatus) =>
    dbMock.dbRead.article.findUnique.mockResolvedValue({ userId: AUTHOR, status: value } as never);

  beforeEach(() => {
    status(ArticleStatus.Draft);
    // The token row as the database holds it, so a revoke is seen by the next resolve.
    let row = tokenRow();
    dbMock.dbWrite.accessToken.findUnique.mockImplementation((async () => row) as never);
    dbMock.dbWrite.accessToken.updateMany.mockImplementation((async () => {
      row = { ...row, revokedAt: new Date() } as never;
      return { count: 1 };
    }) as never);
  });

  it('lets a signed-in holder of a live link comment, and refuses the same session once it is revoked', async () => {
    await expect(gate(as(STRANGER))).resolves.toBeUndefined();
    await revokeArticleShareLink({ id: 7, userId: AUTHOR });
    await expect(gate(as(STRANGER))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a holder whose link has expired', async () => {
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(
      tokenRow({ expiresAt: new Date(Date.now() - 1000) }) as never
    );
    await expect(gate(as(STRANGER))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('lets a signed-out holder read, and refuses a signed-out visitor with no link', async () => {
    await expect(gate(as(undefined))).resolves.toBeUndefined();
    await expect(gate(as(undefined, { cookie: false }))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it("refuses another article's token under this article's cookie", async () => {
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(
      tokenRow({ resourceId: OTHER_ARTICLE }) as never
    );
    await expect(gate(as(STRANGER))).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses a signed-in user who never opened a link', async () => {
    await expect(gate(as(STRANGER, { cookie: false }))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('never lets a shared edge cache keep a draft section, served or refused', async () => {
    const served = as(undefined);
    await expect(gate(served)).resolves.toBeUndefined();
    expect(served.cache).toMatchObject({ edgeTTL: 0, browserTTL: 0, canCache: false });
    const refused = as(undefined, { cookie: false });
    await expect(gate(refused)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(refused.cache).toMatchObject({ edgeTTL: 0, browserTTL: 0, canCache: false });
  });

  // Today's behaviour change: an unpublished article's comments were readable by anyone.
  it('hides an unpublished article from a stranger but not from its owner or a moderator', async () => {
    status(ArticleStatus.Unpublished);
    await expect(gate(as(STRANGER, { cookie: false }))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(gate(as(AUTHOR, { cookie: false }))).resolves.toBeUndefined();
    await expect(
      gate(as(MODERATOR, { cookie: false, isModerator: true }))
    ).resolves.toBeUndefined();
  });

  it("hides an unpublished article's comments from a moderator's scoped key", async () => {
    status(ArticleStatus.Unpublished);
    const scopedModerator = {
      ...as(MODERATOR, { cookie: false, isModerator: true }),
      apiKeyId: 9,
      tokenScope: 1n,
    };
    await expect(gate(scopedModerator)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('follows the article availability rule for comments: owner and moderator, no link', async () => {
    // Answers availability only when the gate selects it.
    dbMock.dbRead.article.findUnique.mockImplementation((async ({
      select,
    }: {
      select?: { availability?: boolean };
    }) => ({
      userId: AUTHOR,
      status: ArticleStatus.Published,
      ...(select?.availability ? { availability: 'Private' } : {}),
    })) as never);
    await expect(gate(as(STRANGER))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(gate(as(undefined))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const owner = as(AUTHOR, { cookie: false });
    await expect(gate(owner)).resolves.toBeUndefined();
    expect(owner.cache).toMatchObject({ edgeTTL: 0, browserTTL: 0, canCache: false });
    const moderator = as(MODERATOR, { cookie: false, isModerator: true });
    await expect(gate(moderator)).resolves.toBeUndefined();
    expect(moderator.cache).toMatchObject({ edgeTTL: 0, browserTTL: 0, canCache: false });
  });

  it('leaves a published article open to everyone', async () => {
    status(ArticleStatus.Published);
    const ctx = as(undefined, { cookie: false });
    await expect(gate(ctx)).resolves.toBeUndefined();
    expect(dbMock.dbWrite.accessToken.findUnique).not.toHaveBeenCalled();
    expect(ctx.cache.edgeTTL).toBe(60);
  });
});

describe('moderators and share links', () => {
  it('lets a moderator list and revoke a link on an article they do not own', async () => {
    const MODERATOR = 30;
    dbMock.dbWrite.accessToken.findUnique.mockResolvedValue(tokenRow() as never);
    const listed = [{ id: 7, createdAt: new Date(), expiresAt: new Date() }];
    dbMock.dbWrite.accessToken.findMany.mockResolvedValue(listed as never);
    expect(
      await getArticleShareLinks({ articleId: ARTICLE, userId: MODERATOR, isModerator: true })
    ).toEqual(listed);
    await revokeArticleShareLink({ id: 7, userId: MODERATOR, isModerator: true });
    expect(dbMock.dbWrite.accessToken.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 7, revokedAt: null } })
    );
  });

  it('still refuses a member who is not the author', async () => {
    await expect(
      getArticleShareLinks({ articleId: ARTICLE, userId: STRANGER, isModerator: false })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// civitai/civitai#10514: the share-link view follows the signed-out report-listed rule.
describe('getArticleByShareToken: images listed on a report', () => {
  const COVER = 5;
  const BANNER = 6;
  const LISTED_BODY = 501;
  const CLEAN_BODY = 502;
  const bodyUrl = (id: number) => `${id}${id}${id}aaaa-bbbb-4ccc-8ddd-${String(id).repeat(4)}`;
  const content = [LISTED_BODY, CLEAN_BODY]
    .map(
      (id) => `<img src="https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${bodyUrl(id)}/x.jpeg">`
    )
    .join('');
  const image = (id: number) => ({
    id,
    url: id === COVER || id === BANNER ? `key-${id}` : bodyUrl(id),
    nsfwLevel: 1,
    userId: AUTHOR,
    hash: 'h',
    width: 8,
    height: 10,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    modelRestricted: false,
    minor: false,
    meta: null,
    metadata: null,
    tags: [],
  });

  let pg: PGlite;
  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL);
      CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb);
      INSERT INTO "Image" (id, "userId") VALUES
        (${COVER}, ${AUTHOR}), (${BANNER}, ${AUTHOR}), (${LISTED_BODY}, ${AUTHOR}), (${CLEAN_BODY}, ${AUTHOR});
      INSERT INTO "CsamReport" (images) VALUES ('[{"id": ${COVER}}, {"id": ${LISTED_BODY}}]');
    `);
    await applyCsamReportListing((sql) => pg.exec(sql));
  });
  afterAll(() => pg?.close());

  beforeEach(() => {
    // The report-listed lookup runs on Postgres; the model lookup finds nothing withheld.
    dbMock.dbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = Prisma.sql(strings, ...(values as never[]));
      return /"CsamReport(ListedImage)?"/.test(sql.text)
        ? (await pg.query(sql.text, sql.values)).rows
        : [];
    }) as never);
    articles({ content, coverImage: image(COVER), bannerImage: image(BANNER) });
    shareCheck({ textHash: sharedArticleTextHash({ title: `Article ${ARTICLE}`, content }) });
    dbMock.dbWrite.imageConnection.findMany.mockResolvedValue([
      { image: image(LISTED_BODY) },
      { image: image(CLEAN_BODY) },
    ] as never);
  });

  const readAs = (
    viewerId: number | undefined,
    reportListedViewer?: { seesReportListed: boolean; ownerSeesReportListed?: boolean }
  ) =>
    getArticleByShareToken({ articleId: ARTICLE, shareToken: TOKEN, viewerId, reportListedViewer });

  const seen = async (...args: Parameters<typeof readAs>) => {
    const result = await readAs(...args);
    if (result.status !== 'ok') throw new Error(`read was ${result.status}`);
    const sent = JSON.stringify(result);
    return {
      cover: result.article.coverImage?.id,
      banner: result.article.bannerImage?.id,
      body: result.article.contentImages.map((i) => i.id),
      listedBodyInHtml: sent.includes(bodyUrl(LISTED_BODY)),
    };
  };

  it.each<[string, number | undefined, Parameters<typeof readAs>[1]]>([
    ['a signed-out link holder', undefined, undefined],
    ['a signed-in link holder', STRANGER, { seesReportListed: false, ownerSeesReportListed: true }],
    [
      'the uploader on a scoped key',
      AUTHOR,
      { seesReportListed: false, ownerSeesReportListed: false },
    ],
  ])('🔴 withholds the listed cover and body image from %s', async (_, viewerId, viewer) => {
    expect(await seen(viewerId, viewer)).toEqual({
      cover: undefined,
      banner: BANNER,
      body: [CLEAN_BODY],
      listedBodyInHtml: false,
    });
  });

  it.each<[string, number | undefined, Parameters<typeof readAs>[1]]>([
    ['their uploader', AUTHOR, { seesReportListed: false, ownerSeesReportListed: true }],
    ['a held-media viewer', STRANGER, { seesReportListed: true, ownerSeesReportListed: true }],
  ])('shows them to %s (control)', async (_, viewerId, viewer) => {
    expect(await seen(viewerId, viewer)).toEqual({
      cover: COVER,
      banner: BANNER,
      body: [LISTED_BODY, CLEAN_BODY],
      listedBodyInHtml: true,
    });
  });
});
