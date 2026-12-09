import type { Mock } from 'vitest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

import {
  pruneArticleOrphanConnections,
  pruneArticleOrphanConnectionsInTx,
  summarizeArticleOrphanPrune,
} from '~/server/services/article.service';

/**
 * The backfill for connections the orphan pass left behind, against real Postgres rows: what it
 * prunes, and the rating and ingestion the article is left with. Ids are invented.
 */

const ARTICLE = 40;
const OWNER = 7;
const COVER = 50;
const KEPT = 51;
const REMOVED_X = 52;
const REMOVED_BLOCKED = 53;
const KEPT_URL = '11111111-1111-4111-8111-111111111111';
const BLOCKED_URL = '22222222-2222-4222-8222-222222222222';
const PG = 1;
const X = 8;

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
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false, metadata jsonb
    );
    CREATE TABLE "CsamQueueSetAside" ("imageId" int PRIMARY KEY, outcome text NOT NULL);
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
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  await h.pg.exec(`
    TRUNCATE "Image", "ImageConnection", "Article", "EntityModeration";
    INSERT INTO "Image" (id, ingestion, "nsfwLevel", url, "blockedFor") VALUES
      (${COVER}, 'Scanned', ${PG}, 'cover-key', NULL),
      (${KEPT}, 'Scanned', ${PG}, '${KEPT_URL}', NULL),
      (${REMOVED_X}, 'Scanned', ${X}, 'removed-x-key', NULL),
      (${REMOVED_BLOCKED}, 'Blocked', 1, '${BLOCKED_URL}', 'moderated');
    INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES
      (${KEPT}, ${ARTICLE}, 'Article'), (${REMOVED_X}, ${ARTICLE}, 'Article'),
      (${REMOVED_BLOCKED}, ${ARTICLE}, 'Article');
    INSERT INTO "Article" (id, title, content, "userId", "publishedAt", status, ingestion, "coverId", "nsfwLevel", "userNsfwLevel")
      VALUES (${ARTICLE}, '', '<p><img src="https://image.civitai.com/x/${KEPT_URL}/original=true"></p>', ${OWNER},
        now(), 'Published', 'Blocked', ${COVER}, ${X}, ${PG});
  `);
});

const connected = async () =>
  (
    await h.pg.query<{ imageId: number }>(
      `SELECT "imageId" FROM "ImageConnection" WHERE "entityId" = ${ARTICLE} ORDER BY 1`
    )
  ).rows.map((row) => row.imageId);

describe('pruneArticleOrphanConnectionsInTx', () => {
  it('prunes the images no longer in the body and lowers the rating and ingestion they held up', async () => {
    const outcome = await h.prisma.$transaction((tx) =>
      pruneArticleOrphanConnectionsInTx(tx, ARTICLE)
    );

    expect(outcome?.pruned.sort()).toEqual([REMOVED_X, REMOVED_BLOCKED]);
    expect(await connected()).toEqual([KEPT]);
    expect(outcome?.before).toEqual({ nsfwLevel: X, ingestion: 'Blocked' });
    expect(outcome?.after).toEqual({ nsfwLevel: PG, ingestion: 'Scanned' });
  });

  it('keeps an article Blocked while its blocked image is still in the body', async () => {
    await h.pg.exec(
      `UPDATE "Article" SET content = content || '<img src="https://image.civitai.com/x/${BLOCKED_URL}/original=true">' WHERE id = ${ARTICLE}`
    );
    const outcome = await h.prisma.$transaction((tx) =>
      pruneArticleOrphanConnectionsInTx(tx, ARTICLE)
    );

    expect(outcome?.pruned).toEqual([REMOVED_X]);
    expect(outcome?.after.ingestion).toBe('Blocked');
  });

  it.each([
    ['held for csam review', `"needsReview" = 'csam'`],
    ['blocked for csam', `"blockedFor" = 'moderated, CSAM'`],
  ])(
    'keeps the connection of a removed image %s, and the article stays Blocked',
    async (_, held) => {
      await h.pg.exec(`UPDATE "Image" SET ${held} WHERE id = ${REMOVED_BLOCKED}`);
      const outcome = await h.prisma.$transaction((tx) =>
        pruneArticleOrphanConnectionsInTx(tx, ARTICLE)
      );

      expect(outcome?.pruned).toEqual([REMOVED_X]);
      expect(await connected()).toEqual([KEPT, REMOVED_BLOCKED]);
      expect(outcome?.after.ingestion).toBe('Blocked');
      expect(outcome?.csamHeld).toBe(1);
    }
  );
});

describe('summarizeArticleOrphanPrune', () => {
  it('splits articles and connections by whether pruning takes the article out of Blocked', async () => {
    const prune = () =>
      h.prisma.$transaction((tx) => pruneArticleOrphanConnectionsInTx(tx, ARTICLE));
    const leaves = (await prune())!;
    // Reset by hand: the blocked image back in the body keeps the article Blocked.
    await h.pg.exec(`
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${REMOVED_X}, ${ARTICLE}, 'Article');
      UPDATE "Article" SET ingestion = 'Blocked', "nsfwLevel" = ${X},
        content = content || '<img src="https://image.civitai.com/x/${BLOCKED_URL}/original=true">';
      INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES (${REMOVED_BLOCKED}, ${ARTICLE}, 'Article');
    `);
    const stays = (await prune())!;

    expect(summarizeArticleOrphanPrune([leaves, stays])).toEqual({
      articles: 2,
      connections: 3,
      leavesBlocked: { articles: 1, connections: 2 },
      leavesBlockedWithCsamHeld: 0,
      otherwise: { articles: 1, connections: 1 },
      ratingLowered: 2,
      ingestionChanged: 1,
    });
  });

  it('counts an article leaving Blocked while it keeps a csam-held connection', () => {
    const leaving = {
      pruned: [REMOVED_X],
      before: { nsfwLevel: X, ingestion: 'Blocked' as const },
      after: { nsfwLevel: PG, ingestion: 'Scanned' as const },
    };
    const summary = summarizeArticleOrphanPrune([
      { ...leaving, csamHeld: 1 },
      { ...leaving, csamHeld: 0 },
    ]);
    expect(summary.leavesBlockedWithCsamHeld).toBe(1);
  });
});

describe('pruneArticleOrphanConnections', () => {
  it('a dry run reports what a real run would leave and changes nothing', async () => {
    (dbMock.dbWrite.$transaction as unknown as Mock).mockImplementation(
      (fn: Parameters<typeof h.prisma.$transaction>[0], opts?: { timeout?: number }) =>
        h.prisma.$transaction(fn, opts)
    );
    const outcome = await pruneArticleOrphanConnections(ARTICLE, { dryRun: true });

    expect(outcome?.pruned.sort()).toEqual([REMOVED_X, REMOVED_BLOCKED]);
    expect(outcome?.after).toEqual({ nsfwLevel: PG, ingestion: 'Scanned' });
    expect(await connected()).toEqual([KEPT, REMOVED_X, REMOVED_BLOCKED]);
    const [article] = (
      await h.pg.query<{ nsfwLevel: number; ingestion: string }>(
        `SELECT "nsfwLevel", ingestion FROM "Article" WHERE id = ${ARTICLE}`
      )
    ).rows;
    expect(article).toEqual({ nsfwLevel: X, ingestion: 'Blocked' });
  });
});
