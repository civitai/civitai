import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  linkArticleContentImages,
  recomputeArticleIngestionInTx,
} from '~/server/services/article.service';

/**
 * An author's save that drops images from the body, against real Postgres rows: which connections
 * `linkArticleContentImages` prunes and queues for cleanup, and the ingestion the recompute then
 * leaves the article with. A csam-held image is withheld from its owner's editor, so the save never
 * carries it; only a moderator may move the article off Blocked. Ids are invented.
 */

const ARTICLE = 40;
const OWNER = 7;
const KEPT = 51;
const HELD = 52;
const KEPT_URL = '11111111-1111-4111-8111-111111111111';
const HELD_URL = '22222222-2222-4222-8222-222222222222';
const body = (...urls: string[]) =>
  urls.map((url) => `<p><img src="https://image.civitai.com/x/${url}/original=true"></p>`).join('');

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
    CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "EntityModerationStatus" AS ENUM ('Pending', 'Succeeded', 'Failed', 'Expired', 'Canceled');
    CREATE TYPE "ReportReason" AS ENUM ('NSFW', 'TOSViolation');
    CREATE TYPE "ReportStatus" AS ENUM ('Pending', 'Actioned', 'Unactioned');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 1,
      "blockedFor" text, "needsReview" text, url text NOT NULL,
      "userId" int NOT NULL DEFAULT ${OWNER}, "tosViolation" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false,
      type text NOT NULL DEFAULT 'image'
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
  // What the save's cleanup queue and server-copy check read.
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
    TRUNCATE "Image", "ImageConnection", "Article", "EntityModeration", "CsamQueueSetAside", "JobQueue";
    INSERT INTO "Image" (id, ingestion, url) VALUES (${KEPT}, 'Scanned', '${KEPT_URL}');
    INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES
      (${KEPT}, ${ARTICLE}, 'Article'), (${HELD}, ${ARTICLE}, 'Article');
    INSERT INTO "Article" (id, title, content, "userId", "publishedAt", status, ingestion)
      VALUES (${ARTICLE}, '', '${body(
    KEPT_URL,
    HELD_URL
  )}', ${OWNER}, now(), 'Published', 'Blocked');
  `);
});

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

/** The author saves the body without the held image, then the article's ingestion is recomputed. */
async function saveWithout() {
  await linkArticleContentImages({
    articleId: ARTICLE,
    content: body(KEPT_URL),
    userId: OWNER,
    ownerId: OWNER,
    addedUrls: new Set(),
  });
  await h.prisma.$transaction((tx) => recomputeArticleIngestionInTx(tx, ARTICLE));
  const { rows } = await h.pg.query<{ ingestion: string }>(
    `SELECT ingestion FROM "Article" WHERE id = ${ARTICLE}`
  );
  return rows[0].ingestion;
}

describe('linkArticleContentImages: a blocked image the author removes', () => {
  it.each([
    ['held for csam review', `'csam', NULL`],
    ['blocked for csam', `NULL, 'moderated, CSAM'`],
  ])('keeps the connection of one %s, and the article stays Blocked', async (_, held) => {
    await h.pg.exec(`INSERT INTO "Image" (id, ingestion, url, "needsReview", "blockedFor")
      VALUES (${HELD}, 'Blocked', '${HELD_URL}', ${held})`);

    expect(await saveWithout()).toBe('Blocked');
    expect(await connected()).toEqual([KEPT, HELD]);
    expect(await queuedForCleanup()).toEqual([]);
  });

  it('prunes the connection of one blocked for anything else, and the article is Scanned', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, ingestion, url, "blockedFor")
      VALUES (${HELD}, 'Blocked', '${HELD_URL}', 'moderated')`);

    expect(await saveWithout()).toBe('Scanned');
    expect(await connected()).toEqual([KEPT]);
    expect(await queuedForCleanup()).toEqual([HELD]);
  });
});

describe('linkArticleContentImages: one body url with two of the owner’s rows', () => {
  it('keeps both connections', async () => {
    await h.pg.exec(
      `INSERT INTO "Image" (id, ingestion, url) VALUES (${HELD}, 'Scanned', '${KEPT_URL}')`
    );

    await linkArticleContentImages({
      articleId: ARTICLE,
      content: body(KEPT_URL),
      userId: OWNER,
      ownerId: OWNER,
      addedUrls: new Set(),
    });

    expect(await connected()).toEqual([KEPT, HELD]);
  });
});
