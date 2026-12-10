import { serverCopyTablesSql } from '@civitai/db-queries/test/image-uses';
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as ImageService from '~/server/services/image.service';
import type * as RatingReview from '~/server/services/article-rating-review.helpers';
import { ReportEntity } from '~/shared/utils/report-helpers';

/**
 * A content url with no image row whose key's issuer cannot be read, or was someone else, gets no
 * row, and the article is held off public until it settles. Once unrecorded keys are refused on
 * save, one with no issue record at all gets no row and no hold. The hold table is the migration's
 * own SQL on PGlite, and the ingestion recompute is the real one, writing the article row there too.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const state = vi.hoisted(() => ({ clickhouseDown: false }));
vi.mock('~/server/clickhouse/client', () => ({
  clickhouse: {
    $query: async () => {
      if (state.clickhouseDown) throw new Error('clickhouse down');
      return [];
    },
  },
}));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  enqueueImageIngestion: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({
  articlesSearchIndex: { queueUpdate: vi.fn(async () => undefined) },
}));
vi.mock('~/server/services/article-rating-review.helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof RatingReview>()),
  maybeAutoResolveDisputeAfterScan: async () => undefined,
}));
const createReport = vi.hoisted(() => vi.fn(async () => null));
vi.mock('~/server/services/report.service', () => ({ createReport }));

const {
  applyArticleContentChange,
  assertArticleContentUrlsUsable,
  keepOffPublicAfterLinkFailure,
  linkArticleContentImages,
  recomputeArticleIngestion,
} = await import('~/server/services/article.service');
const {
  recordUploadKeyOwner,
  ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE,
  ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE,
  MAX_KEYS,
  UNFINISHED_UPLOAD_MESSAGE,
  UNRECORDED_KEYS_ACCEPTED_UNTIL,
} = await import('~/server/services/image-url-ownership');
const {
  CONTENT_LINK_DEFERRAL_BACKSTOP_MS,
  deferContentUrls,
  MAX_UPLOAD_PROBES,
  nextContentLinkHold,
  probeContentUploads,
  writeContentLinkHold,
} = await import('~/server/services/article-content-link-hold');
const { settleContentLinkHolds } = await import('~/server/jobs/article-content-link-hold');
const { enqueueImageIngestion } = await import('~/server/services/image.service');

const ARTICLE_ID = 21;
const AUTHOR = 7;
const OTHER = 8;
const EDITOR = 99;
const KEY = '0a0b0c0d-0000-4000-8000-0000000000bb';
const KEY2 = '0a0b0c0d-0000-4000-8000-0000000000cc';
const img = (key: string) => `<img src="https://image.civitai.com/x/${key}/original=true/a.jpeg">`;
const CONTENT = `<p>${img(KEY)}</p>`;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
// After unrecorded keys are refused on save.
const T0 = new Date(UNRECORDED_KEYS_ACCEPTED_UNTIL.getTime() + DAY);
const at = (ms: number) => new Date(T0.getTime() + ms);

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20261214120000_article_content_link_hold/migration.sql'
  ),
  'utf8'
);

let db: PGlite;
let raw: ReturnType<typeof pgliteRaw>;
const redis = new Map<string, string>();
let textModeration: { status: string; blocked: boolean } | null;
/** A verdict from before verdicts carried a text hash, which the recompute counts as it always did. */
const legacyVerdict = (blocked: boolean) => ({
  status: 'Succeeded',
  blocked,
  contentHash: null,
  result: null,
  updatedAt: new Date('2026-01-01'),
});

const q = async <T>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;

// Read and written as UTC, as Prisma does: PGlite would use the machine's time zone.
const HOLD_COLUMNS = `deferred, refused, "editorId", "deferredSince" AT TIME ZONE 'UTC' AS "deferredSince", "reportedAt" AT TIME ZONE 'UTC' AS "reportedAt"`;
const holdDelegate = {
  findUnique: async ({ where }: { where: { articleId: number } }) =>
    (
      await q(`SELECT ${HOLD_COLUMNS} FROM "ArticleContentLinkHold" WHERE "articleId" = $1`, [
        where.articleId,
      ])
    )[0] ?? null,
  findFirst: async () => (await q(`SELECT "articleId" FROM "ArticleContentLinkHold" LIMIT 1`))[0],
  findMany: async ({
    take,
    orderBy,
  }: {
    take: number;
    orderBy?: Record<string, 'asc' | 'desc'>;
  }) => {
    const [column, direction] = Object.entries(orderBy ?? { articleId: 'asc' })[0];
    return q(
      `SELECT "articleId" FROM "ArticleContentLinkHold" ORDER BY "${column}" ${direction}, "articleId" LIMIT $1`,
      [take]
    );
  },
  updateMany: async ({
    where,
    data,
  }: {
    where: { articleId: number };
    data: { checkedAt?: Date; reportedAt?: Date };
  }) => {
    const [column, value] = Object.entries(data)[0] ?? [];
    if (!column) return { count: 0 };
    await q(
      `UPDATE "ArticleContentLinkHold" SET "${column}" = ($1::timestamptz AT TIME ZONE 'UTC') WHERE "articleId" = $2`,
      [(value as Date).toISOString(), where.articleId]
    );
  },
};

/** The transaction client linking and the recompute use, on the same PGlite. */
const tx = {
  $executeRaw: (...a: Parameters<typeof raw.executeRaw>) => raw.executeRaw(...a),
  $queryRaw: (...a: Parameters<typeof raw.queryRaw>) => raw.queryRaw(...a),
  articleContentLinkHold: holdDelegate,
  image: {
    findMany: async ({
      where,
    }: {
      where: {
        url?: { in: string[] };
        OR?: [{ url: { in: string[] } }, { sourceKey: { in: string[] } }];
        userId?: number;
        id?: unknown;
      };
    }) =>
      where.url || where.OR
        ? q(
            `SELECT id, url, ingestion, "userId", "sourceKey" FROM "Image"
             WHERE (url = ANY($1) OR "sourceKey" = ANY($2)) AND ($3::int IS NULL OR "userId" = $3)`,
            [
              where.url?.in ?? where.OR?.[0].url.in ?? [],
              where.OR?.[1].sourceKey.in ?? [],
              where.userId ?? null,
            ]
          )
        : [],
    findUnique: async () => null,
    createManyAndReturn: async ({ data }: { data: { url: string; userId: number }[] }) => {
      const rows: { id: number; url: string }[] = [];
      for (const row of data)
        rows.push(
          ...(await q<{ id: number; url: string }>(
            `INSERT INTO "Image" (url, "userId") VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id, url`,
            [row.url, row.userId]
          ))
        );
      return rows;
    },
  },
  imageConnection: {
    upsert: async ({ create }: { create: { imageId: number; entityId: number } }) =>
      q(
        `INSERT INTO "ImageConnection" ("imageId", "entityId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [create.imageId, create.entityId]
      ),
    findMany: async ({ where }: { where: { entityId: number; imageId?: { notIn: number[] } } }) =>
      where.imageId
        ? q(
            `SELECT "imageId" FROM "ImageConnection" WHERE "entityId" = $1 AND NOT ("imageId" = ANY($2))`,
            [where.entityId, where.imageId.notIn]
          )
        : (
            await q<{ ingestion: string }>(
              `SELECT i.ingestion FROM "ImageConnection" c JOIN "Image" i ON i.id = c."imageId" WHERE c."entityId" = $1`,
              [where.entityId]
            )
          ).map((r) => ({ image: r })),
    deleteMany: async ({ where }: { where: { entityId: number; imageId: { in: number[] } } }) =>
      q(`DELETE FROM "ImageConnection" WHERE "entityId" = $1 AND "imageId" = ANY($2)`, [
        where.entityId,
        where.imageId.in,
      ]),
  },
  article: {
    findUniqueOrThrow: async ({ where }: { where: { id: number } }) =>
      (
        await q(
          `SELECT ingestion, status, "publishedAt", "userId", title, content, "coverId", "moderatorNsfwLevel" FROM "Article" WHERE id = $1`,
          [where.id]
        )
      )[0],
  },
  entityModeration: { findUnique: async () => textModeration },
};

beforeAll(async () => {
  db = new PGlite();
  raw = pgliteRaw(db);
  // A zone away from UTC, so the hold's own UTC handling, not the machine's, keeps its times.
  await db.exec(`SET TIME ZONE 'America/Denver'`);
  await db.exec(`
    CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
    CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'Processing', 'UnpublishedViolation');
    CREATE TABLE "Article" (id int PRIMARY KEY, "userId" int NOT NULL, title text, content text,
      "coverId" int, status "ArticleStatus" NOT NULL DEFAULT 'Published', "publishedAt" timestamp(3),
      ingestion "ArticleIngestionStatus" NOT NULL DEFAULT 'Scanned', "contentScannedAt" timestamp(3),
      "moderatorNsfwLevel" int);
    ${serverCopyTablesSql};
    CREATE TABLE "Image" (id serial PRIMARY KEY, url text NOT NULL UNIQUE, "userId" int NOT NULL,
      ingestion text NOT NULL DEFAULT 'Pending', "needsReview" text, "blockedFor" text, metadata jsonb,
      "sourceKey" text);
    CREATE TABLE "CsamQueueSetAside" ("imageId" int, outcome text);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, PRIMARY KEY ("imageId", "entityId"));
  `);
  await db.exec(MIGRATION);
});

/** The image store, at the S3 wire: a key in `absent` answers 404, every other key exists. */
const store = { absent: new Set<string>(), down: false };
setEnv({
  S3_IMAGE_B2_ENDPOINT: 'https://b2.example',
  S3_IMAGE_B2_ACCESS_KEY: 'ia',
  S3_IMAGE_B2_SECRET_KEY: 'is',
});
const s3Send = vi.spyOn(S3Client.prototype, 'send').mockImplementation((async (
  command: unknown
) => {
  if (!(command instanceof HeadObjectCommand)) throw new Error('unexpected S3 command');
  if (store.down) throw Object.assign(new Error('503'), { $metadata: { httpStatusCode: 503 } });
  if (store.absent.has(command.input.Key ?? ''))
    throw Object.assign(new Error('NotFound'), {
      name: 'NotFound',
      $metadata: { httpStatusCode: 404 },
    });
  return { ContentLength: 1024 };
}) as never);
afterAll(() => s3Send.mockRestore());

beforeEach(async () => {
  await db.exec(`TRUNCATE "Article", "Image", "ImageConnection", "ArticleContentLinkHold"`);
  store.absent.clear();
  store.down = false;
  await givenArticle();
  redis.clear();
  textModeration = legacyVerdict(false);
  state.clickhouseDown = false;
  createReport.mockClear();
  redisMock.redis.set.mockImplementation((async (k: string, v: string) => {
    redis.set(k, v);
    return 'OK';
  }) as never);
  lookupsUp();
  dbMock.dbWrite.image.findMany.mockImplementation(tx.image.findMany as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(tx.$queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(tx.$executeRaw as never);
  (dbMock.dbWrite as unknown as Record<string, unknown>).articleContentLinkHold = holdDelegate;
  dbMock.dbWrite.article.findUnique.mockImplementation(
    (async ({ where }: { where: { id: number } }) =>
      (
        await q(`SELECT "userId", content, "coverId", status FROM "Article" WHERE id = $1`, [
          where.id,
        ])
      )[0] ?? null) as never
  );
  dbMock.dbWrite.$transaction.mockImplementation(((cb: (t: unknown) => unknown) =>
    cb(tx)) as never);
});

async function givenArticle(
  over: { content?: string; status?: string; moderatorNsfwLevel?: number } = {}
) {
  await q(`DELETE FROM "Article" WHERE id = $1`, [ARTICLE_ID]);
  await q(
    `INSERT INTO "Article" (id, "userId", title, content, status, "moderatorNsfwLevel", "publishedAt")
     VALUES ($1, $2, 'A title', $3, $4, $5, now())`,
    [
      ARTICLE_ID,
      AUTHOR,
      over.content ?? CONTENT,
      over.status ?? 'Published',
      over.moderatorNsfwLevel ?? null,
    ]
  );
}
function lookupsDown() {
  redisMock.redis.mGet.mockRejectedValue(new Error('redis down'));
  state.clickhouseDown = true;
}
function lookupsUp() {
  redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
    keys.map((k) => redis.get(k) ?? null)) as never);
  state.clickhouseDown = false;
}
/** A save's link; it adds every url in the content unless `added` says which. */
const link = (
  over: {
    content?: string;
    userId?: number;
    now?: Date;
    cleanupOnly?: boolean;
    added?: string[];
  } = {}
) =>
  linkArticleContentImages({
    articleId: ARTICLE_ID,
    content: over.content ?? CONTENT,
    userId: over.userId ?? AUTHOR,
    ownerId: AUTHOR,
    addedUrls: new Set(over.added ?? [KEY, KEY2]),
    now: over.now ?? T0,
    cleanupOnly: over.cleanupOnly,
  });
const hold = async () =>
  (await holdDelegate.findUnique({ where: { articleId: ARTICLE_ID } })) as {
    deferred: string[];
    refused: string[];
    deferredSince: Date | null;
  } | null;
const rows = () =>
  q<{ url: string }>(`SELECT url FROM "Image" ORDER BY url`).then((r) => r.map((x) => x.url));
const ingestion = async () =>
  (await q<{ ingestion: string }>(`SELECT ingestion FROM "Article" WHERE id = $1`, [ARTICLE_ID]))[0]
    .ingestion;

describe('linking a url whose key cannot be proved', () => {
  it('with both lookups down, creates no row, defers the url and holds the article', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    lookupsDown();
    await link();
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY]);
    expect(await ingestion()).toBe('Pending');
  });

  it('with the request log alone down, defers a key the issue record does not hold', async () => {
    state.clickhouseDown = true;
    await link();
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY]);
  });

  it('with the issue record alone down, defers a key the request log does not hold', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    redisMock.redis.mGet.mockRejectedValue(new Error('redis down'));
    await link();
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY]);
  });

  it('with the lookups up, refuses a key issued to another user and blocks the article', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    await link();
    expect(await rows()).toEqual([]);
    expect((await hold())?.refused).toEqual([KEY]);
    expect(await ingestion()).toBe('Blocked');
  });

  it("links the owner's key and holds nothing", async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    await link();
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
  });

  it("🔴 makes no row for the owner's upload key a copy was made from", async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    await q(`INSERT INTO "Image" (url, "userId", "sourceKey") VALUES ('copy-key', $1, $2)`, [
      AUTHOR,
      KEY,
    ]);
    await link();
    expect(await rows()).toEqual(['copy-key']);
  });

  it('🔴 with the lookups up, links no row for a key with no issue record and holds nothing', async () => {
    await link();
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
  });

  it("holds only another user's key when the same save also names a key with no record", async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    const content = `<p>${img(KEY)}${img(KEY2)}</p>`;
    await givenArticle({ content });
    await link({ content });
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });

  it('🔴 keeps a refused url refused once the record it was refused on is gone', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    await link();
    redis.clear();
    await link({ now: at(MINUTE) });
    expect(await rows()).toEqual([]);
    expect((await hold())?.refused).toEqual([KEY]);
  });

  it('🔴 keeps a refused url refused through a run that cannot read its record', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    await link();
    redis.clear();
    lookupsDown();
    await link({ now: at(MINUTE) });
    lookupsUp();
    await link({ now: at(2 * MINUTE) });
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });

  it('control: defers a url never refused when its record cannot be read', async () => {
    lookupsDown();
    await link({ now: at(MINUTE) });
    expect(await hold()).toMatchObject({ refused: [], deferred: [KEY] });
  });

  it('keeps a deferred article off public over a moderator rating', async () => {
    await givenArticle({ moderatorNsfwLevel: 1 });
    lookupsDown();
    await link();
    expect(await ingestion()).toBe('Pending');
  });

  it('touches no hold when only cleaning up', async () => {
    lookupsDown();
    await link();
    lookupsUp();
    await recordUploadKeyOwner(KEY, AUTHOR);
    await link({ cleanupOnly: true });
    expect((await hold())?.deferred).toEqual([KEY]);
  });

  it('writes no hold for content the article no longer holds', async () => {
    const wrote = await writeContentLinkHold(tx as never, {
      articleId: ARTICLE_ID,
      content: '<p>older content</p>',
      hold: { deferred: [KEY], refused: [], editorId: AUTHOR, deferredSince: T0, reportedAt: null },
    });
    expect(wrote).toBe(false);
    expect(await hold()).toBeNull();
  });
});

describe('saving content whose stored url cannot be proved', () => {
  const save = () =>
    assertArticleContentUrlsUsable({
      content: CONTENT,
      storedContent: CONTENT,
      userId: AUTHOR,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: Error) =>
        e.message === ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE ? 'refused' : e.message
    );

  it('goes through while the hold can be written, and is refused when it cannot', async () => {
    lookupsDown();
    expect(await save()).toBe('accepted');
    const findFirst = holdDelegate.findFirst;
    holdDelegate.findFirst = async () => {
      throw new Error('relation "ArticleContentLinkHold" does not exist');
    };
    try {
      expect(await save()).toBe('refused');
      lookupsUp();
      expect(await save()).toBe('refused');
    } finally {
      holdDelegate.findFirst = findFirst;
    }
  });

  it("goes through with the lookups up and the hold readable for the owner's key", async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    expect(await save()).toBe('accepted');
  });
});

describe('content naming an existing row by url', () => {
  const COPIES = {
    'a review copy': (id: number) =>
      q(`INSERT INTO "ServiceDealReviewImage" ("reviewId", "imageId") VALUES (1, $1)`, [id]),
    "a deal file's copy": (id: number) =>
      q(`INSERT INTO "ServiceDealFile" ("imageId") VALUES ($1)`, [id]),
  };
  const givenRow = async (userId: number) =>
    (
      await q<{ id: number }>(`INSERT INTO "Image" (url, "userId") VALUES ($1, $2) RETURNING id`, [
        KEY,
        userId,
      ])
    )[0].id;
  const save = (storedContent: string | null) =>
    assertArticleContentUrlsUsable({
      content: CONTENT,
      storedContent,
      userId: AUTHOR,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: { code?: string }) => e.code ?? e
    );
  const connected = async () =>
    (await q<{ imageId: number }>(`SELECT "imageId" FROM "ImageConnection"`)).map((r) => r.imageId);
  /** The ids linking sent to ingestion; every row here is Pending. */
  const queued = () =>
    vi
      .mocked(enqueueImageIngestion)
      .mock.calls.flatMap(([{ images }]) => images.map((image) => image.id));

  beforeEach(async () => {
    vi.mocked(enqueueImageIngestion).mockClear();
    await db.exec(`TRUNCATE "ServiceDealReviewImage", "ServiceDealFile"`);
  });

  it.each(Object.entries(COPIES))('refuses %s a save adds, and links no copy', async (_, mark) => {
    const id = await givenRow(AUTHOR);
    await mark(id);
    expect(await save(null)).toBe('FORBIDDEN');
    await link();
    expect(await connected()).toEqual([]);
    expect(queued()).toEqual([]);
    expect(await rows()).toEqual([KEY]);
  });

  it.each(Object.entries(COPIES))(
    'accepts %s already stored, and still links no copy',
    async (_, mark) => {
      await mark(await givenRow(AUTHOR));
      expect(await save(CONTENT)).toBe('accepted');
      await link();
      expect(await connected()).toEqual([]);
      expect(queued()).toEqual([]);
    }
  );

  it("accepts and links the owner's own image", async () => {
    const id = await givenRow(AUTHOR);
    expect(await save(null)).toBe('accepted');
    await link();
    expect(await connected()).toEqual([id]);
    expect(queued()).toEqual([id]);
  });

  it("🔴 refuses another user's image a save adds", async () => {
    await givenRow(OTHER);
    expect(await save(null)).toBe('BAD_REQUEST');
  });

  it("🔴 links no row for another user's image already stored, and makes no copy", async () => {
    await givenRow(OTHER);
    // `Image.url` is not unique in production, so a copy is caught at the create, not the table.
    const create = vi.spyOn(tx.image, 'createManyAndReturn');
    expect(await save(CONTENT)).toBe('accepted');
    await link();
    expect(await connected()).toEqual([]);
    expect(queued()).toEqual([]);
    expect(create.mock.calls.flatMap(([{ data }]) => data.map((row) => row.url))).toEqual([]);
    create.mockRestore();
  });

  it("🔴 refuses a save that adds another user's image beside the owner's own", async () => {
    await givenRow(AUTHOR);
    await q(`INSERT INTO "Image" (url, "userId") VALUES ($1, $2)`, [KEY2, OTHER]);
    const result = await assertArticleContentUrlsUsable({
      content: `<p>${img(KEY)}${img(KEY2)}</p>`,
      storedContent: null,
      userId: AUTHOR,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: { code?: string }) => e.code ?? e
    );
    expect(result).toBe('BAD_REQUEST');
  });

  it("🔴 refuses a moderator's save that adds their own image to someone else's article", async () => {
    await givenRow(EDITOR);
    const result = await assertArticleContentUrlsUsable({
      content: CONTENT,
      storedContent: null,
      userId: EDITOR,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: { code?: string }) => e.code ?? e
    );
    expect(result).toBe('BAD_REQUEST');
  });

  it('🔴 links no row for a stored key with no record when a moderator saves', async () => {
    await link({ userId: EDITOR });
    expect(await rows()).toEqual([]);
  });

  it("links the author's row for a key the moderator's edit uploaded", async () => {
    await recordUploadKeyOwner(KEY, EDITOR);
    await link({ userId: EDITOR });
    expect(await q(`SELECT "userId" FROM "Image" WHERE url = $1`, [KEY])).toEqual([
      { userId: AUTHOR },
    ]);
  });

  it("🔴 keeps an image a moderator's edit uploads linked through the author's next save", async () => {
    await recordUploadKeyOwner(KEY, EDITOR);
    await link({ userId: EDITOR });
    const owners = () =>
      q<{ userId: number }>(`SELECT "userId" FROM "Image" WHERE url = $1`, [KEY]);
    expect(await owners()).toEqual([{ userId: AUTHOR }]);
    const [{ id }] = await q<{ id: number }>(`SELECT id FROM "Image" WHERE url = $1`, [KEY]);
    await link();
    expect(await connected()).toEqual([id]);
  });

  it("🔴 links no row a moderator's edit created, for an article that is not theirs", async () => {
    await givenRow(EDITOR);
    await link({ userId: EDITOR });
    expect(await connected()).toEqual([]);
  });
});

describe('content linking to a site image', () => {
  const href = (key: string) =>
    `<p><a href="https://image.civitai.com/x/${key}/original=true/a.jpeg">see</a></p>`;
  const save = (content: string, storedContent: string | null) =>
    assertArticleContentUrlsUsable({
      content,
      storedContent,
      userId: AUTHOR,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: Error) => e.message
    );

  it('🔴 refuses a save that adds a link to an image with no row', async () => {
    expect(await save(href(KEY2), null)).toBe(ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE);
  });

  it('🔴 refuses a link to an image with no row on every site image host', async () => {
    for (const host of [
      'https://s3.us-east-1.wasabisys.com/civitai-media',
      'https://civitai-prod.s3.amazonaws.com',
    ])
      expect(await save(`<p><a href="${host}/${KEY2}/a.jpeg">see</a></p>`, null)).toBe(
        ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE
      );
  });

  it('🔴 refuses a link the parser reads past a kept-looking spelling', async () => {
    await q(`INSERT INTO "Image" (url, "userId") VALUES ($1, $2)`, [KEY, AUTHOR]);
    const kept = `https://image.civitai.com/x/${KEY}/a.jpeg`;
    const bad = `https://image.civitai.com/x/${KEY2}/a.jpeg`;
    for (const tag of [
      `<a title=" href="${kept}" title=">x" href="${bad}">`,
      `<a x=a"b\vhref="${kept}" y=">" href="${bad}">`,
      `<a title=' href="${kept}">' href="${bad}">`,
    ])
      expect(await save(`<p>${tag}see</a></p>`, null)).toBe(
        ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE
      );
  });

  it('🔴 refuses a link to an image with no row beside media the save keeps', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    expect(await save(`${CONTENT}${href(KEY2)}`, CONTENT)).toBe(
      ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE
    );
  });

  it('🔴 refuses a link to an image with no row however the tag is spelled', async () => {
    const bad = `https://image.civitai.com/x/${KEY2}/a.jpeg`;
    for (const tag of [`<A HREF="${bad}">`, `<a\nhref="${bad}">`, `<a/href="${bad}">`])
      expect(await save(`<p>${tag}see</a></p>`, null)).toBe(
        ARTICLE_CONTENT_LINK_UNAVAILABLE_MESSAGE
      );
  });

  it('🔴 accepts a link to a row stored with an upper-case key', async () => {
    await q(`INSERT INTO "Image" (url, "userId") VALUES ($1, $2)`, [KEY2.toUpperCase(), OTHER]);
    expect(await save(href(KEY2.toUpperCase()), null)).toBe('accepted');
  });

  it('🔴 accepts a link to an image in the body that is not linked yet', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    expect(await save(`${CONTENT}${href(KEY)}`, CONTENT)).toBe('accepted');
  });

  it('🔴 accepts a link naming a uuid on another host', async () => {
    expect(await save(`<p><a href="https://example.com/${KEY2}">see</a></p>`, null)).toBe(
      'accepted'
    );
  });

  it('accepts a link to an image that has a row', async () => {
    await q(`INSERT INTO "Image" (url, "userId") VALUES ($1, $2)`, [KEY2, OTHER]);
    expect(await save(href(KEY2), null)).toBe('accepted');
  });

  it('accepts a link already stored', async () => {
    expect(await save(href(KEY2), href(KEY2))).toBe('accepted');
  });
});

describe('settling a held article', () => {
  beforeEach(async () => {
    lookupsDown();
    await link();
    lookupsUp();
  });

  it('links the url once the owner is proved, and the article follows its images again', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
    // The new row is unscanned, so the article waits for it, then follows its scan.
    expect(await ingestion()).toBe('Pending');
    await q(`UPDATE "Image" SET ingestion = 'Scanned'`);
    await recomputeArticleIngestion(ARTICLE_ID);
    expect(await ingestion()).toBe('Scanned');
  });

  it('returns to what the article was for other reasons, not to public', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    textModeration = legacyVerdict(true);
    await recomputeArticleIngestion(ARTICLE_ID);
    expect(await ingestion()).toBe('Blocked');
    await settleContentLinkHolds(at(10 * MINUTE));
    await q(`UPDATE "Image" SET ingestion = 'Scanned'`);
    await recomputeArticleIngestion(ARTICLE_ID);
    expect(await hold()).toBeNull();
    expect(await ingestion()).toBe('Blocked');
  });

  it('keeps the article blocked when the key turns out to be issued to another user', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect((await hold())?.refused).toEqual([KEY]);
    expect(await ingestion()).toBe('Blocked');
  });

  it('settles a url saved by an editor against the editor', async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    lookupsDown();
    await link({ userId: EDITOR });
    lookupsUp();
    await recordUploadKeyOwner(KEY, EDITOR);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
  });

  it('settles against the content as it is now, not as it was held', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    await q(`UPDATE "Article" SET content = $1`, ['<p>the image was removed</p>']);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
  });

  it('keeps the rest deferred, and its start, when one of two urls settles', async () => {
    const both = `<p>${img(KEY)}${img(KEY2)}</p>`;
    await givenArticle({ content: both });
    lookupsDown();
    await link({ content: both });
    lookupsUp();
    await recordUploadKeyOwner(KEY, AUTHOR);
    state.clickhouseDown = true;
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY]);
    const left = await hold();
    expect(left?.deferred).toEqual([KEY2]);
    expect(left?.deferredSince?.getTime()).toBe(T0.getTime());
  });

  it('leaves the url deferred while the lookups are still down', async () => {
    lookupsDown();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY]);
  });
});

// Who a hold settles against, and whose keys a save may vouch for: civitai/civitai#12204.
describe("a held url and a later editor's save", () => {
  const editorOf = async () =>
    (
      await q<{ editorId: number }>(
        `SELECT "editorId" FROM "ArticleContentLinkHold" WHERE "articleId" = $1`,
        [ARTICLE_ID]
      )
    )[0]?.editorId;
  const both = `<p>${img(KEY)}${img(KEY2)}</p>`;
  const save = (userId: number, content = CONTENT) =>
    assertArticleContentUrlsUsable({
      articleId: ARTICLE_ID,
      content,
      storedContent: CONTENT,
      userId,
      ownerId: AUTHOR,
    }).then(
      () => 'accepted',
      (e: { code?: string }) => e.code ?? e
    );

  beforeEach(async () => {
    lookupsDown();
    await link();
    lookupsUp();
    await recordUploadKeyOwner(KEY, EDITOR);
  });

  it("🔴 refuses a moderator's save, and links no row, for an owner-held url issued to the moderator", async () => {
    expect(await save(EDITOR)).toBe('BAD_REQUEST');
    await link({ userId: EDITOR, added: [] });
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });

  it("🔴 keeps settling against the editor who first held it, through a later editor's save", async () => {
    lookupsDown();
    await q(`UPDATE "Article" SET content = $1`, [both]);
    await link({ userId: EDITOR, content: both, added: [KEY2] });
    // The later save did rewrite the hold.
    expect((await hold())?.deferred.sort()).toEqual([KEY, KEY2]);
    expect(await editorOf()).toBe(AUTHOR);
    lookupsUp();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).not.toContain(KEY);
    expect((await hold())?.refused).toContain(KEY);
  });

  it("control: a hold first taken by a moderator's save settles against the moderator", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    lookupsDown();
    await link({ userId: EDITOR });
    expect(await editorOf()).toBe(EDITOR);
    lookupsUp();
    expect(await save(EDITOR)).toBe('accepted');
  });

  it("🔴 settles a stored url a moderator's save could not prove against the owner, not the moderator", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    lookupsDown();
    // A failed lookup proves nothing either way: the save goes on, and linking defers the url.
    expect(await save(EDITOR)).toBe('accepted');
    await link({ userId: EDITOR, added: [] });
    expect(await hold()).toMatchObject({ deferred: [KEY] });
    expect(await editorOf()).toBe(AUTHOR);
    lookupsUp();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });

  it("proves a url a later editor's save adds against them, and a held one against the hold's editor", async () => {
    await recordUploadKeyOwner(KEY2, EDITOR);
    await q(`UPDATE "Article" SET content = $1`, [both]);
    await link({ userId: EDITOR, content: both, added: [KEY2] });
    expect(await rows()).toEqual([KEY2]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
    expect(await editorOf()).toBe(AUTHOR);
  });

  it("🔴 settles a stored url against the owner when a moderator's save also adds their own", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    await recordUploadKeyOwner(KEY2, EDITOR);
    await q(`UPDATE "Article" SET content = $1`, [both]);
    lookupsDown();
    await link({ userId: EDITOR, content: both, added: [KEY2] });
    expect((await hold())?.deferred.sort()).toEqual([KEY, KEY2]);
    expect(await editorOf()).toBe(AUTHOR);
    lookupsUp();
    await settleContentLinkHolds(at(10 * MINUTE));
    // The moderator's own KEY2 fails closed with it: one editor per hold.
    expect(await rows()).toEqual([]);
    expect((await hold())?.refused.sort()).toEqual([KEY, KEY2]);
  });

  it('🔴 keeps the first editor when a later save adds every url the hold then holds', async () => {
    const own = `<p>${img(KEY2)}</p>`;
    await q(`UPDATE "Article" SET content = $1`, [own]);
    lookupsDown();
    await link({ userId: OTHER, content: own, added: [KEY2] });
    expect(await hold()).toMatchObject({ deferred: [KEY2] });
    expect(await editorOf()).toBe(AUTHOR);
  });

  it("control: a moderator's save that adds every url it holds settles against the moderator", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    await recordUploadKeyOwner(KEY2, EDITOR);
    const own = `<p>${img(KEY2)}</p>`;
    await q(`UPDATE "Article" SET content = $1`, [own]);
    lookupsDown();
    await link({ userId: EDITOR, content: own, added: [KEY2] });
    expect(await editorOf()).toBe(EDITOR);
    lookupsUp();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY2]);
    expect(await hold()).toBeNull();
  });

  it("🔴 holds a stored url against the owner when a moderator's save fails to link", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    const failed = (userId: number, addedUrls: string[]) =>
      keepOffPublicAfterLinkFailure({
        articleId: ARTICLE_ID,
        content: CONTENT,
        userId,
        ownerId: AUTHOR,
        addedUrls: new Set(addedUrls),
        ingestion: 'Rescan' as never,
        now: T0,
      });
    await failed(EDITOR, []);
    expect(await editorOf()).toBe(AUTHOR);
    // A hold already taken keeps its editor through a later failure.
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    await failed(EDITOR, [KEY]);
    expect(await editorOf()).toBe(EDITOR);
    await failed(OTHER, [KEY]);
    expect(await editorOf()).toBe(EDITOR);
  });

  it("🔴 a moderator's edit through the save path adopts only the url it adds", async () => {
    await q(`TRUNCATE "ArticleContentLinkHold"`);
    await recordUploadKeyOwner(KEY2, EDITOR);
    await q(`UPDATE "Article" SET content = $1, status = 'Draft'`, [both]);
    await applyArticleContentChange({
      id: ARTICLE_ID,
      userId: EDITOR,
      content: both,
      context: {
        ownerId: AUTHOR,
        title: 'A title',
        previousContent: CONTENT,
        coverId: null,
        bannerId: null,
        publication: { status: 'Draft' as never, scheduledAt: null },
      },
    });
    expect(await rows()).toEqual([KEY2]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });

  it("refuses the owner's re-save of an owner-held url issued to someone else, and adopts nothing", async () => {
    expect(await save(AUTHOR)).toBe('BAD_REQUEST');
    await link({ added: [] });
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
    expect(await editorOf()).toBe(AUTHOR);
  });
});

describe('a deferral that does not settle', () => {
  beforeEach(async () => {
    lookupsDown();
    await link();
  });

  it('files one moderator report once it is older than the backstop, across many retries', async () => {
    for (let t = 10 * MINUTE; t < CONTENT_LINK_DEFERRAL_BACKSTOP_MS; t += 4 * 60 * MINUTE)
      await settleContentLinkHolds(at(t));
    expect(createReport).not.toHaveBeenCalled();
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS + MINUTE));
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS + 11 * MINUTE));
    expect(createReport).toHaveBeenCalledOnce();
    expect(createReport).toHaveBeenCalledWith(
      expect.objectContaining({
        id: ARTICLE_ID,
        type: ReportEntity.Article,
        reason: 'AdminAttention',
        foldIntoPendingOnly: true,
      })
    );
  });

  it('files no report for an article nobody else can see', async () => {
    await q(`UPDATE "Article" SET status = 'Draft'`);
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS + MINUTE));
    expect(createReport).not.toHaveBeenCalled();
  });
});

describe('the settle job', () => {
  it('goes on to the next article when one fails, and moves the failed one to the back', async () => {
    lookupsDown();
    await link();
    const OTHER_ARTICLE = 23;
    await q(`INSERT INTO "Article" (id, "userId", content) VALUES ($1, $2, $3)`, [
      OTHER_ARTICLE,
      AUTHOR,
      CONTENT,
    ]);
    await q(
      `INSERT INTO "ArticleContentLinkHold" ("articleId", deferred, "editorId", "checkedAt") VALUES ($1, $2, $3, '2000-01-01')`,
      [OTHER_ARTICLE, [KEY], AUTHOR]
    );
    const findUnique = dbMock.dbWrite.article.findUnique.getMockImplementation()!;
    dbMock.dbWrite.article.findUnique.mockImplementation((async (args: {
      where: { id: number };
    }) => {
      if (args.where.id === OTHER_ARTICLE) throw new Error('unreadable');
      return findUnique(args as never);
    }) as never);
    lookupsUp();
    await recordUploadKeyOwner(KEY, AUTHOR);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await hold()).toBeNull();
    const [failed] = await q<{ checkedAt: Date }>(
      `SELECT "checkedAt" AT TIME ZONE 'UTC' AS "checkedAt" FROM "ArticleContentLinkHold" WHERE "articleId" = $1`,
      [OTHER_ARTICLE]
    );
    expect(failed.checkedAt.getTime()).toBe(at(10 * MINUTE).getTime());
  });
});

describe('an image whose upload did not finish', () => {
  // The editor's url for a file still in the browser; its id is not an upload key.
  const BLOB = `blob:https://civitai.red/${KEY}`;
  const content = `<p><edge-media url="${BLOB}" type="image"></edge-media>${img(KEY2)}</p>`;

  it('refuses the save with a message to add it again, new or already stored', async () => {
    await recordUploadKeyOwner(KEY, AUTHOR);
    for (const storedContent of [CONTENT, content]) {
      const save = assertArticleContentUrlsUsable({
        content,
        storedContent,
        userId: AUTHOR,
        ownerId: AUTHOR,
      });
      await expect(save).rejects.toThrow(UNFINISHED_UPLOAD_MESSAGE);
    }
  });

  // Deliberate: a blob: url renders only in its uploader's own tab, so it is skipped, not held.
  it('gets no image row when stored content is linked, and holds nothing', async () => {
    await recordUploadKeyOwner(KEY2, AUTHOR);
    await givenArticle({ content });
    await link({ content });
    expect(await rows()).toEqual([KEY2]);
    expect(await hold()).toBeNull();
  });

  // Deliberate, unlike blob: a data: image renders its bytes, unscanned, to every reader.
  it('holds the article on a stored data: image, with no image row', async () => {
    const DATA =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk';
    const dataContent = `<p><edge-media url="${DATA}" type="image"></edge-media>${img(KEY2)}</p>`;
    await recordUploadKeyOwner(KEY2, AUTHOR);
    await givenArticle({ content: dataContent });
    await link({ content: dataContent });
    expect(await rows()).toEqual([KEY2]);
    expect((await hold())?.refused).toEqual([DATA]);
    expect(await ingestion()).toBe('Blocked');
  });
});

describe('classifying many urls', () => {
  it('checks every url of an article longer than one lookup takes', async () => {
    const keys = Array.from(
      { length: 17 },
      (_, i) => `0a0b0c0d-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    for (const key of keys) await recordUploadKeyOwner(key, OTHER);
    const content = `<p>${keys.map(img).join('')}</p>`;
    await givenArticle({ content });
    await link({ content });
    expect((await hold())?.refused.sort()).toEqual([...keys].sort());
  });

  it('refuses a media url naming more keys than one lookup reads', async () => {
    const keys = Array.from(
      { length: MAX_KEYS + 1 },
      (_, i) => `0a0b0c0d-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    for (const key of keys) await recordUploadKeyOwner(key, AUTHOR);
    const url = keys.join(' ');
    const content = `<edge-media url="${url}"></edge-media>`;
    await givenArticle({ content });
    await link({ content });
    expect(await rows()).toEqual([]);
    expect((await hold())?.refused).toEqual([url]);
  });
});

describe('the hold write', () => {
  it('clears no hold for content the article no longer holds', async () => {
    lookupsDown();
    await link();
    const cleared = await writeContentLinkHold(tx as never, {
      articleId: ARTICLE_ID,
      content: '<p>older content</p>',
      hold: null,
    });
    expect(cleared).toBe(false);
    expect((await hold())?.deferred).toEqual([KEY]);
  });

  it('holds the content a later save wrote when it lost the race to it', async () => {
    const later = `<p>a later save</p>${CONTENT}`;
    await givenArticle({ content: later });
    lookupsDown();
    await link({ content: CONTENT });
    expect((await hold())?.deferred).toEqual([KEY]);
    expect(await ingestion()).toBe('Pending');
  });

  it('keeps a report time only while the same deferral lasts', () => {
    const previous = {
      deferred: [KEY],
      refused: [],
      editorId: AUTHOR,
      deferredSince: T0,
      reportedAt: at(MINUTE),
    };
    const next = (p: typeof previous | null, deferred: string[]) =>
      nextContentLinkHold(p, { deferred, refused: [KEY2], editorId: AUTHOR }, at(2 * MINUTE));
    expect(next(previous, [KEY])?.reportedAt).toEqual(at(MINUTE));
    expect(next(previous, [])?.reportedAt).toBeNull();
    expect(next({ ...previous, deferred: [] }, [KEY])?.reportedAt).toBeNull();
  });
});

describe('a deferred url still unrecorded once the lookups are back', () => {
  beforeEach(async () => {
    lookupsDown();
    await link();
    lookupsUp();
  });

  it('gets no row, and releases the article, once unrecorded keys are refused on save', async () => {
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
  });

  it('links before that', async () => {
    await settleContentLinkHolds(new Date(UNRECORDED_KEYS_ACCEPTED_UNTIL.getTime() - MINUTE));
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
  });
});

describe('a failed link', () => {
  it('takes the article off public and keeps it there until its urls settle', async () => {
    await keepOffPublicAfterLinkFailure({
      articleId: ARTICLE_ID,
      content: CONTENT,
      userId: AUTHOR,
      ownerId: AUTHOR,
      addedUrls: new Set([KEY]),
      ingestion: 'Rescan' as never,
      now: T0,
    });
    expect(await ingestion()).toBe('Rescan');
    expect((await hold())?.deferred).toEqual([KEY]);
    // A later recompute, from a webhook or the reconcile job, does not make it public again.
    await recomputeArticleIngestion(ARTICLE_ID);
    expect(await ingestion()).toBe('Pending');
  });

  const fail = (now: Date) =>
    keepOffPublicAfterLinkFailure({
      articleId: ARTICLE_ID,
      content: CONTENT,
      userId: AUTHOR,
      ownerId: AUTHOR,
      addedUrls: new Set([KEY]),
      ingestion: 'Rescan' as never,
      now,
    });

  it('reports at the backstop from the first failure, however often it fails again', async () => {
    lookupsDown();
    await fail(T0);
    await fail(at(23 * 60 * MINUTE));
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS + MINUTE));
    expect(createReport).toHaveBeenCalledOnce();
  });

  it('keeps a refused url refused', async () => {
    await recordUploadKeyOwner(KEY, OTHER);
    await link();
    await fail(at(MINUTE));
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [] });
  });
});

describe('a deferred url unrecorded over many passes', () => {
  it('gets no row on every later pass, not only the first', async () => {
    lookupsDown();
    await link();
    lookupsUp();
    await settleContentLinkHolds(at(10 * MINUTE));
    await settleContentLinkHolds(at(20 * MINUTE));
    await link({ now: at(30 * MINUTE) });
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
  });
});

describe('a url whose upload is not in the image store', () => {
  beforeEach(() => recordUploadKeyOwner(KEY, AUTHOR));

  it('gets no image row, is deferred, and keeps the article off public', async () => {
    store.absent.add(KEY);
    await link();
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY]);
    expect(await ingestion()).toBe('Pending');
  });

  it('links once the upload shows up', async () => {
    store.absent.add(KEY);
    await link();
    store.absent.clear();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
  });

  it('links only the urls whose uploads exist', async () => {
    await recordUploadKeyOwner(KEY2, AUTHOR);
    store.absent.add(KEY2);
    const content = `<p>${img(KEY)}${img(KEY2)}</p>`;
    await givenArticle({ content });
    await link({ content });
    expect(await rows()).toEqual([KEY]);
    expect((await hold())?.deferred).toEqual([KEY2]);
  });

  it('probes a bounded number of urls per link, linking the rest as before', async () => {
    const keys = Array.from(
      { length: MAX_UPLOAD_PROBES + 1 },
      (_, i) => `0a0b0c0d-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    for (const key of keys) {
      await recordUploadKeyOwner(key, AUTHOR);
      store.absent.add(key);
    }
    const content = `<p>${keys.map(img).join('')}</p>`;
    await givenArticle({ content });
    s3Send.mockClear();
    await link({ content });
    expect(s3Send).toHaveBeenCalledTimes(MAX_UPLOAD_PROBES);
    expect((await hold())?.deferred).toHaveLength(MAX_UPLOAD_PROBES);
    expect(await rows()).toHaveLength(1);
  });

  it('is not probed when the issue record cannot be read, and is handled as on main', async () => {
    await recordUploadKeyOwner(KEY2, AUTHOR);
    const content = `<p>${img(KEY2)}</p>`;
    await givenArticle({ content });
    store.absent.add(KEY2);
    lookupsDown();
    s3Send.mockClear();
    await link({ content });
    expect(s3Send).not.toHaveBeenCalled();
    // As on main with the lookups down: classification defers it for that, not for its upload.
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY2]);
    lookupsUp();
    store.absent.clear();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([KEY2]);
  });

  it('is refused, not deferred, when its key was issued to another user', async () => {
    await recordUploadKeyOwner(KEY2, OTHER);
    const content = `<p>${img(KEY2)}</p>`;
    await givenArticle({ content });
    store.absent.add(KEY2);
    s3Send.mockClear();
    await link({ content });
    expect(s3Send).not.toHaveBeenCalled();
    expect(await hold()).toMatchObject({ deferred: [], refused: [KEY2] });
    expect(await ingestion()).toBe('Blocked');
  });

  it('defers a key written in upper case like its stored lowercase form', async () => {
    const upper = KEY2.toUpperCase();
    await recordUploadKeyOwner(KEY2, AUTHOR);
    const content = `<edge-media url="${upper}" type="image"></edge-media>`;
    await givenArticle({ content });
    store.absent.add(KEY2);
    await link({ content });
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([upper]);
  });

  it('is not probed or deferred, and gets no row, when its key has no issue record', async () => {
    // Such a key may predate the store the probe asks, so its absence there proves nothing.
    const content = `<p>${img(KEY2)}</p>`;
    await givenArticle({ content });
    store.absent.add(KEY2);
    s3Send.mockClear();
    await link({ content });
    expect(s3Send).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
  });

  it('stops probing at the first unreadable answer, linking the rest as before', async () => {
    const keys = Array.from(
      { length: 12 },
      (_, i) => `0a0b0c0d-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    for (const key of keys) await recordUploadKeyOwner(key, AUTHOR);
    const content = `<p>${keys.map(img).join('')}</p>`;
    await givenArticle({ content });
    store.down = true;
    s3Send.mockClear();
    await link({ content });
    // One round of the 4 concurrent probes, not all 12.
    expect(s3Send.mock.calls.length).toBeGreaterThan(0);
    expect(s3Send.mock.calls.length).toBeLessThanOrEqual(4);
    expect(await rows()).toHaveLength(keys.length);
  });

  it('stays deferred when a later settle gets no answer from the store', async () => {
    const content = `<p>${img(KEY2)}</p>`;
    await recordUploadKeyOwner(KEY2, AUTHOR);
    await givenArticle({ content });
    store.absent.add(KEY2);
    await link({ content });
    store.down = true;
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await hold()).toMatchObject({ deferred: [KEY2], refused: [] });
    expect(await ingestion()).toBe('Pending');
  });

  it('control: links as before when the store cannot be read', async () => {
    store.absent.add(KEY);
    store.down = true;
    await link();
    expect(await rows()).toEqual([KEY]);
    expect(await hold()).toBeNull();
  });
});

describe('deferring urls found absent by the bulk migration', () => {
  const defer = (urls: string[], content = CONTENT) =>
    deferContentUrls({ articleId: ARTICLE_ID, content, urls, editorId: AUTHOR, now: T0 });

  it('holds the article off public until they settle', async () => {
    expect(await defer([KEY])).toBe(true);
    expect((await hold())?.deferred).toEqual([KEY]);
    await recomputeArticleIngestion(ARTICLE_ID);
    expect(await ingestion()).toBe('Pending');
  });

  it('keeps what the hold already refused and deferred', async () => {
    const content = `<p>${img(KEY)}${img(KEY2)}</p>`;
    await givenArticle({ content });
    await recordUploadKeyOwner(KEY, OTHER);
    await link({ content });
    expect((await hold())?.refused).toEqual([KEY]);
    await defer([KEY2], content);
    expect(await hold()).toMatchObject({ refused: [KEY], deferred: [KEY2] });
  });
});

describe('probing a slow store', () => {
  it('starts no probe past the time budget', async () => {
    const keys = Array.from(
      { length: 12 },
      (_, i) => `0a0b0c0d-0000-4000-8000-${String(i).padStart(12, '0')}`
    );
    const answer = s3Send.getMockImplementation();
    s3Send.mockImplementation((async (...args: Parameters<NonNullable<typeof answer>>) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return answer?.(...args);
    }) as never);
    s3Send.mockClear();
    try {
      const { present } = await probeContentUploads(keys, { budgetMs: 100 });
      // Rounds of 4 start at about 0ms and 60ms; none starts after 100ms.
      expect(s3Send.mock.calls.length).toBeGreaterThan(0);
      expect(s3Send.mock.calls.length).toBeLessThan(keys.length);
      expect(present.size).toBe(s3Send.mock.calls.length);
    } finally {
      s3Send.mockImplementation(answer as never);
    }
  });
});

describe('a url still absent past the deferral backstop', () => {
  const content = `<p>${img(KEY2)}</p>`;
  const PAST = CONTENT_LINK_DEFERRAL_BACKSTOP_MS + MINUTE;
  beforeEach(async () => {
    await recordUploadKeyOwner(KEY2, AUTHOR);
    await givenArticle({ content });
    store.absent.add(KEY2);
    await link({ content });
  });

  it('leaves the hold and links as before, not refused after the cutoff, filing no report', async () => {
    expect(at(PAST) >= UNRECORDED_KEYS_ACCEPTED_UNTIL).toBe(true);
    await settleContentLinkHolds(at(PAST));
    expect(await rows()).toEqual([KEY2]);
    expect(await hold()).toBeNull();
    expect(createReport).not.toHaveBeenCalled();
  });

  it('gets no row, and is not refused, if its issue record is gone by then', async () => {
    redis.clear();
    await settleContentLinkHolds(at(PAST));
    expect(await rows()).toEqual([]);
    expect(await hold()).toBeNull();
    expect(await ingestion()).not.toBe('Blocked');
  });

  it('stays deferred, not refused, if its issue record is gone within the backstop', async () => {
    redis.clear();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect(await hold()).toMatchObject({ deferred: [KEY2], refused: [] });
    expect(await ingestion()).toBe('Pending');
  });

  it('stays deferred, not linked early, while the issue record cannot be read', async () => {
    lookupsDown();
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY2]);
  });

  it('control: stays deferred within the backstop', async () => {
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS - MINUTE));
    expect(await rows()).toEqual([]);
    expect((await hold())?.deferred).toEqual([KEY2]);
  });
});

describe('control: a hold deferred for another reason past the backstop', () => {
  it('keeps that url and still reports, while the absent one is released', async () => {
    const content = `<p>${img(KEY)}${img(KEY2)}</p>`;
    await givenArticle({ content });
    await recordUploadKeyOwner(KEY2, AUTHOR);
    store.absent.add(KEY2);
    // KEY has no issue record and the request log is down, so it is deferred for that.
    state.clickhouseDown = true;
    await link({ content });
    expect((await hold())?.deferred.sort()).toEqual([KEY, KEY2].sort());
    await settleContentLinkHolds(at(CONTENT_LINK_DEFERRAL_BACKSTOP_MS + MINUTE));
    expect(await rows()).toEqual([KEY2]);
    expect((await hold())?.deferred).toEqual([KEY]);
    expect(createReport).toHaveBeenCalledOnce();
  });
});

describe('a deferred url that is not a bare upload key', () => {
  it('is classified again once the lookups are back', async () => {
    const url = `https://image.civitai.com/x/${KEY}/original=true/a.jpeg`;
    const content = `<edge-media url="${url}" type="image"></edge-media>`;
    await givenArticle({ content });
    lookupsDown();
    await link({ content });
    expect((await hold())?.deferred).toEqual([url]);
    lookupsUp();
    await recordUploadKeyOwner(KEY, AUTHOR);
    await settleContentLinkHolds(at(10 * MINUTE));
    expect(await rows()).toEqual([url]);
    expect(await hold()).toBeNull();
  });
});
