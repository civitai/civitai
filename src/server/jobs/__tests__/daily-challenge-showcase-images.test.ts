import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

/**
 * The showcase images challenge creation hands to the model, read with the real SQL against an
 * in-process Postgres. Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { getShowcaseImagesOfModel } = await import('~/server/jobs/daily-challenge-processing');

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int NOT NULL);
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int NOT NULL, index int NOT NULL);
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "modelVersionId" int);
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL, width int, height int, "postId" int, index int NOT NULL,
      ingestion "ImageIngestionStatus" NOT NULL, "nsfwLevel" int NOT NULL,
      "blockedFor" text, "needsReview" text, "tosViolation" boolean NOT NULL DEFAULT false
    );
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`TRUNCATE "Model", "ModelVersion", "Post", "Image"`);
  await db.exec(`
    INSERT INTO "Model" VALUES (1, 10);
    INSERT INTO "ModelVersion" VALUES (2, 1, 0);
    INSERT INTO "Post" VALUES (3, 10, 2);
  `);
  dbMock.dbRead.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(pgliteRaw(db).queryRaw as never);
});

async function addImage(id: number, image: Record<string, unknown> = {}) {
  const row = {
    ingestion: 'Scanned',
    nsfwLevel: 1,
    blockedFor: null,
    needsReview: null,
    tosViolation: false,
    ...image,
  };
  await db.query(
    `INSERT INTO "Image" (id, url, "postId", index, ingestion, "nsfwLevel", "blockedFor",
       "needsReview", "tosViolation") VALUES ($1, $2, 3, $1, $3, $4, $5, $6, $7)`,
    [
      id,
      `showcase-${id}`,
      row.ingestion,
      row.nsfwLevel,
      row.blockedFor,
      row.needsReview,
      row.tosViolation,
    ]
  );
}

describe('getShowcaseImagesOfModel', () => {
  it('returns a scanned, rated showcase image with no flag (control)', async () => {
    await addImage(1);

    const images = await getShowcaseImagesOfModel(1, 5);

    expect(images.map((image) => image.id)).toEqual([1]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a block reason', { blockedFor: 'reason' }],
    ['a review flag', { needsReview: 'tag' }],
    ['an unfinished scan', { ingestion: 'Pending' }],
    ['a ToS violation', { tosViolation: true }],
  ])('skips an image that has %s', async (_, image) => {
    await addImage(1, image);
    await addImage(2);

    const images = await getShowcaseImagesOfModel(1, 5);

    expect(images.map((row) => row.id)).toEqual([2]);
  });
});
