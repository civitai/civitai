import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { ImageConnectionType } from '~/server/common/enums';
import { getContentMedia } from '~/server/services/article-content-cleanup.service';
import {
  addedContentUrls,
  assertArticleContentUrlsUsable,
  linkArticleContentImages,
  pruneArticleOrphanConnectionsInTx,
} from '~/server/services/article.service';
import { linkContentImagesInTx } from '~/server/services/content-images.service';
import { ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE } from '~/server/services/image-url-ownership';

/**
 * Article body media must be site uploads: a bare upload key. A save may not add any other media
 * url; one the stored body already holds still saves, gets no row, and keeps a row it already has
 * linked. Against real Postgres rows. Ids are invented.
 */

const ARTICLE = 40;
const OWNER = 7;
const KEPT = 51;
const EXISTING = 60;
const KEPT_URL = '11111111-1111-4111-8111-111111111111';
const UPLOAD_KEY = '33333333-3333-4333-8333-333333333333';
const HOST_URL = `https://image.civitai.com/x/${KEPT_URL}/original=true`;
const NON_UPLOAD = 'https://example.com/a.png';
const NON_UPLOAD_WITH_ROW = 'https://example.com/b.png';
const media = (url: string, type = 'image') =>
  `<edge-media url="${url}" type="${type}"></edge-media>`;
const img = (uuid: string) =>
  `<p><img src="https://image.civitai.com/x/${uuid}/original=true"></p>`;
const STORED = media(NON_UPLOAD_WITH_ROW) + img(KEPT_URL);

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
    CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TYPE "NsfwLevel" AS ENUM ('None', 'Soft', 'Mature', 'X', 'Blocked');
    CREATE TYPE "EntityModerationStatus" AS ENUM ('Pending', 'Succeeded', 'Failed', 'Expired', 'Canceled');
    CREATE TYPE "ReportReason" AS ENUM ('NSFW', 'TOSViolation');
    CREATE TYPE "ReportStatus" AS ENUM ('Pending', 'Actioned', 'Unactioned');
    CREATE TABLE "Image" (
      id serial PRIMARY KEY, url text NOT NULL, "userId" int NOT NULL DEFAULT ${OWNER},
      type "MediaType" NOT NULL DEFAULT 'image', name text, ingestion "ImageIngestionStatus" NOT NULL,
      "scanRequestedAt" timestamp(3), "nsfwLevel" int NOT NULL DEFAULT 1, "needsReview" text, "postId" int,
      "acceptableMinor" boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false,
      "blockedFor" text, "createdAt" timestamp(3) NOT NULL DEFAULT now(), "updatedAt" timestamp(3),
      metadata jsonb, nsfw "NsfwLevel", "nsfwLevelLocked" boolean, "hideMeta" boolean,
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
      "modelRestricted" boolean NOT NULL DEFAULT false
    );
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
    CREATE TYPE "JobQueueType" AS ENUM ('PendingDelete', 'ImageStorageDelete', 'UpdateNsfwLevel', 'CdnAccessSync');
    CREATE TABLE "JobQueue" (
      "entityId" int NOT NULL, "entityType" "EntityType" NOT NULL, type "JobQueueType" NOT NULL,
      data jsonb, "createdAt" timestamp NOT NULL DEFAULT now(), UNIQUE ("entityType", "entityId", type)
    );
    CREATE TABLE "CsamReport" (
      id serial PRIMARY KEY, "userId" int, images jsonb NOT NULL DEFAULT '[]', details jsonb NOT NULL DEFAULT '{}'
    );
    CREATE TABLE "Report" (id int PRIMARY KEY, reason "ReportReason" NOT NULL, status "ReportStatus" NOT NULL DEFAULT 'Pending');
    CREATE TABLE "ArticleReport" ("articleId" int NOT NULL, "reportId" int NOT NULL);
    CREATE TABLE "AccessToken" (
      id serial PRIMARY KEY, "resourceType" text NOT NULL, "resourceId" int NOT NULL, "revokedAt" timestamp(3)
    );
    CREATE TABLE "ImageConnection" ("imageId" int NOT NULL, "entityId" int NOT NULL, "entityType" text NOT NULL,
      PRIMARY KEY ("imageId", "entityType", "entityId"));
    CREATE TABLE "Article" (
      id int PRIMARY KEY, title text NOT NULL, content text NOT NULL, "userId" int NOT NULL,
      "publishedAt" timestamp(3), status "ArticleStatus" NOT NULL, ingestion "ArticleIngestionStatus" NOT NULL,
      "coverId" int, "bannerId" int, "nsfwLevel" int NOT NULL DEFAULT 0, "userNsfwLevel" int NOT NULL DEFAULT 0,
      "moderatorNsfwLevel" int, metadata jsonb, "contentScannedAt" timestamp(3), "scanRequestedAt" timestamp(3)
    );
    CREATE TABLE "EntityModeration" (
      id serial PRIMARY KEY, "entityType" text NOT NULL, "entityId" int NOT NULL,
      status "EntityModerationStatus" NOT NULL, blocked boolean, "contentHash" text, result jsonb,
      "retryCount" int NOT NULL DEFAULT 0, "triggeredLabels" text[] NOT NULL DEFAULT '{}', "nsfwLevel" int,
      "updatedAt" timestamp(3) NOT NULL DEFAULT now(), UNIQUE ("entityType", "entityId")
    );
    CREATE TABLE "ArticleContentLinkHold" (
      "articleId" int PRIMARY KEY, deferred text[] NOT NULL DEFAULT '{}', refused text[] NOT NULL DEFAULT '{}',
      "editorId" int NOT NULL, "deferredSince" timestamp(3), "reportedAt" timestamp(3)
    );
  `);
  await h.pg.exec(imageUseTablesSql);
  await applyCsamReportListing((sql) => h.pg.exec(sql));
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  dbMock.dbWrite.$transaction.mockImplementation(((fn: never) =>
    h.prisma.$transaction(fn)) as never);
  dbMock.dbWrite.image.findMany.mockImplementation(((args: never) =>
    h.prisma.image.findMany(args)) as never);
  await h.pg.exec(`
    TRUNCATE "Image", "ImageConnection", "Article", "EntityModeration", "CsamQueueSetAside", "JobQueue", "ArticleContentLinkHold";
    INSERT INTO "Image" (id, ingestion, url) VALUES
      (${KEPT}, 'Scanned', '${KEPT_URL}'), (${EXISTING}, 'Scanned', '${NON_UPLOAD_WITH_ROW}');
    SELECT setval(pg_get_serial_sequence('"Image"', 'id'), 100);
    INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES
      (${KEPT}, ${ARTICLE}, 'Article'), (${EXISTING}, ${ARTICLE}, 'Article');
    INSERT INTO "Article" (id, title, content, "userId", "publishedAt", status, ingestion)
      VALUES (${ARTICLE}, '', '${STORED}', ${OWNER}, now(), 'Published', 'Scanned');
  `);
});

const imageUrls = async () =>
  (await h.pg.query<{ url: string }>(`SELECT url FROM "Image" ORDER BY id`)).rows.map((r) => r.url);
const connected = async () =>
  (
    await h.pg.query<{ imageId: number }>(
      `SELECT "imageId" FROM "ImageConnection" WHERE "entityId" = ${ARTICLE} ORDER BY 1`
    )
  ).rows.map((row) => row.imageId);
const queuedForCleanup = async () =>
  (
    await h.pg.query<{ entityId: number }>(
      `SELECT "entityId" FROM "JobQueue" WHERE type = 'PendingDelete' ORDER BY 1`
    )
  ).rows.map((row) => row.entityId);

const check = (content: string, storedContent: string | null = STORED) =>
  assertArticleContentUrlsUsable({
    articleId: ARTICLE,
    content,
    storedContent,
    userId: OWNER,
    ownerId: OWNER,
  });

/** A save of `content` over the stored body, as upsertArticle runs it: the check, then the link. */
async function save(content: string) {
  await check(content);
  await linkArticleContentImages({
    articleId: ARTICLE,
    content,
    userId: OWNER,
    ownerId: OWNER,
    addedUrls: addedContentUrls(content, STORED),
  });
}

describe('the save check', () => {
  it.each([
    ['an absolute url on another host', media(NON_UPLOAD)],
    ['a video on another host', media(NON_UPLOAD, 'video')],
    ['an image host url with no upload key', media('https://image.civitai.com/x/cat.png')],
  ])('refuses %s a save adds', async (_case, added) => {
    await expect(check(STORED + added)).rejects.toMatchObject({
      message: ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE,
    });
  });

  it('refuses an image host url holding the key that a save adds, even one with a row', async () => {
    await h.pg.exec(`INSERT INTO "Image" (ingestion, url) VALUES ('Scanned', '${HOST_URL}')`);

    await expect(check(STORED + media(HOST_URL))).rejects.toMatchObject({
      message: ARTICLE_CONTENT_IMAGE_UNAVAILABLE_MESSAGE,
    });
  });

  it.each([
    ['a bare image key', media(KEPT_URL)],
    ['a bare video key', media(KEPT_URL, 'video')],
    ['an img on the image host', img(KEPT_URL)],
  ])('saves %s (control)', async (_case, added) => {
    await expect(check(added, null)).resolves.toBeUndefined();
  });

  it('saves a url the stored body already holds, with or without a row', async () => {
    await expect(
      check(media(NON_UPLOAD) + '<p>edited</p>', media(NON_UPLOAD))
    ).resolves.toBeUndefined();
    await expect(check(STORED + '<p>edited</p>')).resolves.toBeUndefined();
  });
});

describe('linking', () => {
  it('makes no row for a stored url that is not a site upload', async () => {
    const before = await imageUrls();

    await linkArticleContentImages({
      articleId: ARTICLE,
      content: STORED + media(NON_UPLOAD),
      userId: OWNER,
      ownerId: OWNER,
      addedUrls: new Set(),
    });

    expect(await imageUrls()).toEqual(before);
    // Nor does it hold the article's ingestion for it.
    expect((await h.pg.query(`SELECT 1 FROM "ArticleContentLinkHold"`)).rows).toEqual([]);
  });

  it('makes a row for an upload key, and none for a url that is not one, in the same body', async () => {
    const body = media(UPLOAD_KEY, 'video') + media(NON_UPLOAD);

    await h.prisma.$transaction((tx) =>
      linkContentImagesInTx(tx, {
        entityType: ImageConnectionType.Article,
        entityId: ARTICLE,
        media: getContentMedia(body),
        ownerId: OWNER,
        creatable: () => true,
      })
    );

    expect(await imageUrls()).toEqual([KEPT_URL, NON_UPLOAD_WITH_ROW, UPLOAD_KEY]);
  });

  // The rows it returns go to the scan as they are: one without its type is scanned as an image,
  // and a video scanned as an image fails, leaving its article at Error.
  it('hands each row to the scan with its own type, new or already Pending', async () => {
    const PENDING_VIDEO = '44444444-4444-4444-8444-444444444444';
    const NEW_IMAGE = '55555555-5555-4555-8555-555555555555';
    await h.pg.exec(
      `INSERT INTO "Image" (ingestion, url, type) VALUES ('Pending', '${PENDING_VIDEO}', 'video')`
    );
    const body = media(UPLOAD_KEY, 'video') + media(PENDING_VIDEO, 'video') + media(NEW_IMAGE);

    const linked = await h.prisma.$transaction((tx) =>
      linkContentImagesInTx(tx, {
        entityType: ImageConnectionType.Article,
        entityId: ARTICLE,
        media: getContentMedia(body),
        ownerId: OWNER,
        creatable: () => true,
      })
    );

    const types = Object.fromEntries(
      [...linked.created, ...linked.pendingExisting].map((row) => [row.url, row.type])
    );
    expect(types).toEqual({
      [UPLOAD_KEY]: 'video',
      [PENDING_VIDEO]: 'video',
      [NEW_IMAGE]: 'image',
    });
  });
});

describe('a row the body already has, for a url that is not a site upload', () => {
  it('stays, and stays linked, through a save', async () => {
    await save(STORED + '<p>edited</p>');

    expect(await connected()).toEqual([KEPT, EXISTING]);
    expect(await queuedForCleanup()).toEqual([]);
  });

  it('stays, and stays linked, through a rescan and the orphan prune', async () => {
    await save(STORED);
    await h.prisma.$transaction((tx) => pruneArticleOrphanConnectionsInTx(tx, ARTICLE));

    expect(await connected()).toEqual([KEPT, EXISTING]);
    expect(await queuedForCleanup()).toEqual([]);
  });

  it('is unlinked once a save removes its url (control)', async () => {
    await save(img(KEPT_URL));

    expect(await connected()).toEqual([KEPT]);
    expect(await queuedForCleanup()).toEqual([EXISTING]);
  });
});
