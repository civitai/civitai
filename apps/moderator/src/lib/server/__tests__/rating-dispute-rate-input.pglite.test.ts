import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import type * as ThumbnailCache from '../thumbnail-cache';
import {
  freshRatingReviewDb,
  ratingReviewKysely,
  rows,
  seedArticle,
  seedUser,
} from './rating-review-pglite.harness';

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
  get dbWrite() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
// Redis and search: the rating write's after-commit work.
vi.mock('../cache', () => ({ bustCachedObject: vi.fn(async () => undefined) }));
vi.mock('../image-moderation-effects', () => ({
  bustPostGalleryCaches: vi.fn(async () => undefined),
}));
vi.mock('../profile-picture-cache', () => ({ bustProfilePictures: vi.fn(async () => undefined) }));
vi.mock('../thumbnail-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof ThumbnailCache>()),
  invalidateThumbnails: vi.fn(async () => undefined),
}));
vi.mock('../image-models-reindex', () => ({
  queueDocumentsForImageMinorChanges: vi.fn(async () => undefined),
}));

const { rateDisputeInputAction } = await import('../rating-dispute-rate-input');

const HERE = dirname(fileURLToPath(import.meta.url));
const TRIGGERS = join(
  HERE,
  '../../../../../../packages/civitai-db-schema/prisma/programmability/nsfw_level_update_triggers.sql'
);
/** The real "Image" nsfw-level trigger: the path by which a rating re-derives its article. */
const imageTriggerSql = () => {
  const text = readFileSync(TRIGGERS, 'utf8');
  return text.slice(0, text.indexOf('CREATE OR REPLACE FUNCTION update_post_nsfw_level'));
};

const R = 4;
const PG = 1;
const MOD = { id: 5, roles: ['moderator:admin'] };

let db: PGlite;

beforeEach(async () => {
  db = await freshRatingReviewDb();
  await db.exec(`
    ALTER TABLE "Image" ADD COLUMN "blockedFor" TEXT, ADD COLUMN "pHash" BIGINT,
      ADD COLUMN "userId" INTEGER, ADD COLUMN "metadata" JSONB,
      ADD COLUMN "nsfwLevelLocked" BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE "ImageCdnModeratorDelete" ("imageId" INTEGER PRIMARY KEY, url TEXT NOT NULL, "userId" INTEGER, "csamReview" BOOLEAN NOT NULL DEFAULT true);
    CREATE TABLE "BlockedImage" (hash BIGINT, reason TEXT);
    CREATE TABLE "ScanLabelItem" (id INTEGER PRIMARY KEY, "imageId" INTEGER, "voidReason" TEXT);
    CREATE TABLE "ScanLabelFlag" ("itemId" INTEGER, snapshot JSONB);
    CREATE TABLE "ScanLabelVote" ("itemId" INTEGER, reason TEXT);
    CREATE TABLE "CsamReport" (id SERIAL PRIMARY KEY, "userId" INTEGER, details JSONB, images JSONB, "reportSentAt" TIMESTAMP);
    CREATE TABLE "ImageRatingRequest" ("imageId" INTEGER, status TEXT);
    CREATE TABLE "Model3D" (id SERIAL PRIMARY KEY, "thumbnailImageId" INTEGER, "nsfwLevel" INTEGER NOT NULL DEFAULT 0, "lockedProperties" TEXT[] NOT NULL DEFAULT '{}');
    CREATE TABLE "Model3DMetric" ("model3dId" INTEGER, "nsfwLevel" INTEGER);
  `);
  await applyCsamReportListing((sql) => db.exec(sql));
  await db.exec(imageTriggerSql());
  dbHandle.current = ratingReviewKysely(db);
});

afterEach(async () => {
  dbHandle.current = null;
  await db.close();
});

async function image(nsfwLevel: number) {
  const [r] = await rows<{ id: number }>(
    db,
    `INSERT INTO "Image" ("url", "type", "nsfwLevel") VALUES ('k', 'image', $1) RETURNING "id"`,
    [nsfwLevel]
  );
  return r.id;
}
async function disputedArticle() {
  const owner = await seedUser(db, 'owner');
  const articleId = await seedArticle(db, { userNsfwLevel: PG, userId: owner });
  const raiser = await image(R);
  await db.query(
    `INSERT INTO "ImageConnection" ("imageId", "entityType", "entityId") VALUES ($1, 'Article', $2)`,
    [raiser, articleId]
  );
  const [r] = await rows<{ id: number }>(
    db,
    `INSERT INTO "RatingReview" ("entityType", "entityId", "userId", "currentLevel", "suggestedLevel", "status")
     VALUES ('Article', $1, $2, ${R}, ${PG}, 'Pending') RETURNING "id"`,
    [articleId, owner]
  );
  return { reviewId: r.id, raiser, articleId, owner };
}

const rate = (fields: Record<string, number>) => {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, String(v));
  return rateDisputeInputAction({
    request: { formData: async () => form },
    locals: { user: MOD },
  } as never);
};
const levelOf = async (id: number) =>
  (await rows<{ nsfwLevel: number }>(db, `SELECT "nsfwLevel" FROM "Image" WHERE id = $1`, [id]))[0]
    .nsfwLevel;

describe('rateDisputeInputAction', () => {
  it('re-rates an image that sets the article, logs it against the dispute, and queues the re-derive', async () => {
    const { reviewId, raiser } = await disputedArticle();

    expect(await rate({ reviewId, imageId: raiser, nsfwLevel: PG })).toEqual({ success: true });

    expect(await levelOf(raiser)).toBe(PG);
    expect(
      await rows(db, `SELECT "metadata"->>'nsfwLevelReason' AS reason FROM "Image" WHERE id = $1`, [
        raiser,
      ])
    ).toEqual([{ reason: `Rating dispute #${reviewId}` }]);
    expect(
      await rows(db, `SELECT "userId", "entityId", "activity", "details" FROM "ModActivity"`)
    ).toEqual([
      { userId: MOD.id, entityId: raiser, activity: 'setNsfwLevel', details: { from: R, to: PG } },
    ]);
    expect(await rows(db, `SELECT "entityType", "entityId", "type" FROM "JobQueue"`)).toEqual([
      { entityType: 'Image', entityId: raiser, type: 'UpdateNsfwLevel' },
    ]);
  });

  it("refuses an image that is not one of the disputed article's, and leaves it as it was", async () => {
    const { reviewId } = await disputedArticle();
    const foreign = await image(R);

    expect(await rate({ reviewId, imageId: foreign, nsfwLevel: PG })).toMatchObject({
      status: 409,
    });
    expect(await levelOf(foreign)).toBe(R);
  });

  it('refuses a dispute that is no longer Pending', async () => {
    const { reviewId, raiser } = await disputedArticle();
    for (const status of ['Actioned', 'Unactioned']) {
      await db.query(`UPDATE "RatingReview" SET status = $1::"ReportStatus" WHERE id = $2`, [
        status,
        reviewId,
      ]);

      expect(await rate({ reviewId, imageId: raiser, nsfwLevel: PG })).toMatchObject({
        status: 409,
      });
    }
    expect(await levelOf(raiser)).toBe(R);
  });

  it("refuses another type's dispute whose entity id is the article's", async () => {
    const { raiser, articleId, owner } = await disputedArticle();
    const [post] = await rows<{ id: number }>(
      db,
      `INSERT INTO "RatingReview" ("entityType", "entityId", "userId", "currentLevel", "suggestedLevel", "status")
       VALUES ('Post', $1, $2, ${R}, ${PG}, 'Pending') RETURNING "id"`,
      [articleId, owner]
    );

    expect(await rate({ reviewId: post.id, imageId: raiser, nsfwLevel: PG })).toMatchObject({
      status: 400,
    });
    expect(await levelOf(raiser)).toBe(R);
  });

  it('refuses a level the card does not offer, such as Blocked', async () => {
    const { reviewId, raiser } = await disputedArticle();

    expect(await rate({ reviewId, imageId: raiser, nsfwLevel: 32 })).toMatchObject({ status: 400 });
    expect(await levelOf(raiser)).toBe(R);
  });

  it('refuses a CSAM-marked image to a moderator holding the grant', async () => {
    const { reviewId, raiser } = await disputedArticle();
    await db.query(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = $1`, [raiser]);

    expect(await rate({ reviewId, imageId: raiser, nsfwLevel: PG })).toMatchObject({
      status: 403,
    });
    expect(await levelOf(raiser)).toBe(R);
  });
});
