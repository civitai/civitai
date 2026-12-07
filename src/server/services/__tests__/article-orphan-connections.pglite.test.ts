import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { orphanedArticleImageIds } from '~/server/services/article.service';

/**
 * Which of an article's image connections a save prunes, against real Postgres rows: the Prisma
 * filter decides it in SQL, where a NULL column is neither equal nor unequal to anything.
 * Ids are invented.
 */

const ARTICLE = 40;
const IN_BODY = 1;
const REMOVED = 2;
const REMOVED_UNDER_REVIEW = 3;
const CSAM_HELD = 4;
const IMAGE_DELETED = 6;
const CSAM_BLOCKED = 7;
const CSAM_SET_ASIDE = 8;
const OTHER_ARTICLE = 41;

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TABLE "Image" (id int PRIMARY KEY, "needsReview" text, "blockedFor" text);
    CREATE TABLE "CsamQueueSetAside" ("imageId" int PRIMARY KEY, outcome text NOT NULL);
    CREATE TABLE "ImageConnection" ("imageId" int NOT NULL, "entityId" int NOT NULL,
      "entityType" text NOT NULL, PRIMARY KEY ("imageId", "entityType", "entityId"));
  `);
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  await h.pg.exec(`
    TRUNCATE "ImageConnection", "Image", "CsamQueueSetAside";
    INSERT INTO "Image" (id, "needsReview", "blockedFor") VALUES
      (${IN_BODY}, NULL, NULL), (${REMOVED}, NULL, 'moderated'), (${REMOVED_UNDER_REVIEW}, 'appeal', NULL),
      (${CSAM_HELD}, 'csam', NULL), (5, NULL, NULL), (${CSAM_BLOCKED}, NULL, 'moderated, CSAM'),
      (${CSAM_SET_ASIDE}, 'csam', NULL);
    INSERT INTO "CsamQueueSetAside" ("imageId", outcome) VALUES (${CSAM_SET_ASIDE}, 'Dismissed');
    INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES
      (${IN_BODY}, ${ARTICLE}, 'Article'), (${REMOVED}, ${ARTICLE}, 'Article'),
      (${REMOVED_UNDER_REVIEW}, ${ARTICLE}, 'Article'), (${CSAM_HELD}, ${ARTICLE}, 'Article'),
      (${IMAGE_DELETED}, ${ARTICLE}, 'Article'), (${CSAM_BLOCKED}, ${ARTICLE}, 'Article'),
      (${CSAM_SET_ASIDE}, ${ARTICLE}, 'Article'), (5, ${OTHER_ARTICLE}, 'Article'), (${REMOVED}, ${ARTICLE}, 'Post');
  `);
});

describe('orphanedArticleImageIds', () => {
  it('returns an image removed from the body whatever its review state, except one held for csam, by review or by block (#8999)', async () => {
    const orphans = await orphanedArticleImageIds(h.prisma, ARTICLE, [IN_BODY]);
    expect(orphans.sort((a, b) => a - b)).toEqual([REMOVED, REMOVED_UNDER_REVIEW, IMAGE_DELETED]);
  });

  it('returns every unheld connection when the body keeps no image', async () => {
    const orphans = await orphanedArticleImageIds(h.prisma, ARTICLE, []);
    expect(orphans.sort((a, b) => a - b)).toEqual([
      IN_BODY,
      REMOVED,
      REMOVED_UNDER_REVIEW,
      IMAGE_DELETED,
    ]);
  });
});
