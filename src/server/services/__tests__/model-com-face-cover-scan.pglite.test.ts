import { PGlite } from '@electric-sql/pglite';
import type { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as Hooks from '~/server/events/points/hooks';
import { NsfwLevel, SearchIndexUpdateQueueAction } from '~/server/common/enums';

/**
 * `updateModelNsfwLevels` against real rows: a mature model reaches civitai.com only through a .com
 * cover that passed the image scan. Ids are invented.
 */

vi.mock('~/server/events/points/hooks', async (importOriginal) => ({
  ...(await importOriginal<typeof Hooks>()),
  onStorySparkPostsHidden: vi.fn(),
  onStorySparkPostsRestored: vi.fn(),
}));
// Hand-listed, as in nsfwLevels.scan-floor.test.ts: the real modules build clients at load.
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/server/search-index', () => ({
  articlesSearchIndex: { queueUpdate: vi.fn() },
  bountiesSearchIndex: { queueUpdate: vi.fn() },
  collectionsSearchIndex: { queueUpdate: vi.fn() },
  comicsSearchIndex: { queueUpdate: vi.fn() },
  modelsSearchIndex: { queueUpdate: vi.fn() },
}));

const { updateModelNsfwLevels } = await import('~/server/services/nsfwLevels.service');
const { modelsSearchIndex } = await import('~/server/search-index/models.search-index');

const PG = 1;
const SFW_LEVELS = 1 | 2;
const MODEL_ID = 7;
const OWNER = 101;
const COVER_ID = 40;

let db: PGlite;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Model" (
      id int PRIMARY KEY, "userId" int, nsfw boolean, "nsfwLevel" int,
      "sfwName" text, "sfwCoverImageId" int
    );
    CREATE TABLE "ModelVersion" (id int PRIMARY KEY, "modelId" int, "nsfwLevel" int, status text);
    CREATE TABLE "Post" (
      id int PRIMARY KEY, "modelVersionId" int, "userId" int, "publishedAt" timestamp
    );
    CREATE TABLE "Image" (
      id int PRIMARY KEY, "postId" int, "nsfwLevel" int, "needsReview" text,
      "acceptableMinor" boolean, "tosViolation" boolean, ingestion text
    );
    CREATE TABLE "ImageConnection" ("imageId" int, "entityType" text, "entityId" int);
  `);
  dbMock.dbWrite.$queryRaw.mockImplementation(
    (async (sql: Prisma.Sql) => (await db.query(sql.text, sql.values)).rows) as never
  );
});
afterAll(() => db.close());

beforeEach(async () => {
  await db.exec(`
    DELETE FROM "Model"; DELETE FROM "ModelVersion"; DELETE FROM "Post"; DELETE FROM "Image";
    DELETE FROM "ImageConnection";
    INSERT INTO "Model" VALUES (${MODEL_ID}, ${OWNER}, true, 28, 'Retro Style', ${COVER_ID});
    INSERT INTO "ModelVersion" VALUES (1, ${MODEL_ID}, 28, 'Published');
    INSERT INTO "Post" VALUES (1, 1, ${OWNER}, now());
  `);
});

/** The model's .com levels after the recompute, for a .com cover with these flags. */
async function comLevelsWithCover(flags: { acceptableMinor?: boolean; tosViolation?: boolean }) {
  await db.query(`INSERT INTO "Image" VALUES ($1, 1, $2, NULL, $3, $4, 'Scanned')`, [
    COVER_ID,
    PG,
    flags.acceptableMinor ?? false,
    flags.tosViolation ?? false,
  ]);
  await updateModelNsfwLevels([MODEL_ID]);
  const { rows } = await db.query<{ nsfwLevel: number }>(
    `SELECT "nsfwLevel" FROM "Model" WHERE id = $1`,
    [MODEL_ID]
  );
  return rows[0].nsfwLevel & SFW_LEVELS;
}

describe('a mature model on civitai.com through its .com cover', () => {
  it('is listed on .com with a clean PG cover', async () => {
    expect(await comLevelsWithCover({})).toBe(PG);
  });

  it('stays off .com when its cover is flagged for a minor', async () => {
    expect(await comLevelsWithCover({ acceptableMinor: true })).toBe(0);
  });

  it('stays off .com when its cover is a ToS violation', async () => {
    expect(await comLevelsWithCover({ tosViolation: true })).toBe(0);
  });

  // Search filters .com hits by the indexed level, so the reindex is what drops a removed face.
  it('leaves .com and is reindexed once its .com cover is removed', async () => {
    expect(await comLevelsWithCover({})).toBe(PG);
    await db.exec(`UPDATE "Model" SET "sfwCoverImageId" = NULL WHERE id = ${MODEL_ID}`);
    const queueUpdate = vi.spyOn(modelsSearchIndex, 'queueUpdate').mockResolvedValue(undefined);

    try {
      await updateModelNsfwLevels([MODEL_ID]);
      expect(queueUpdate).toHaveBeenCalledWith([
        { id: MODEL_ID, action: SearchIndexUpdateQueueAction.Update },
      ]);
    } finally {
      queueUpdate.mockRestore();
    }

    const { rows } = await db.query<{ nsfwLevel: number }>(
      `SELECT "nsfwLevel" FROM "Model" WHERE id = $1`,
      [MODEL_ID]
    );
    expect(rows[0].nsfwLevel & SFW_LEVELS).toBe(0);
  });
});

const R = 4;
const X = 16;

async function modelLevel(id: number) {
  await updateModelNsfwLevels([id]);
  const { rows } = await db.query<{ nsfwLevel: number }>(
    `SELECT "nsfwLevel" FROM "Model" WHERE id = $1`,
    [id]
  );
  return rows[0].nsfwLevel;
}

/** A description image of `modelId`, connected as `entityType`. */
async function descriptionImage(
  id: number,
  modelId: number,
  entityType: 'Model' | 'ModelSfw',
  { level, ingestion = 'Scanned' }: { level: number; ingestion?: string }
) {
  await db.query(`INSERT INTO "Image" VALUES ($1, NULL, $2, NULL, false, false, $3)`, [
    id,
    level,
    ingestion,
  ]);
  await db.query(`INSERT INTO "ImageConnection" VALUES ($1, $2, $3)`, [id, entityType, modelId]);
}

describe('a model description image', () => {
  it('adds its level to a model with a Published version', async () => {
    await db.exec(`
      INSERT INTO "Model" VALUES (8, ${OWNER}, false, ${PG}, NULL, NULL);
      INSERT INTO "ModelVersion" VALUES (2, 8, ${PG}, 'Published');
    `);
    await descriptionImage(50, 8, 'Model', { level: X });
    expect(await modelLevel(8)).toBe(PG | X);
  });

  it('only adds bits to a model with no Published version', async () => {
    await db.exec(`INSERT INTO "Model" VALUES (9, ${OWNER}, false, 2, NULL, NULL);`);
    await descriptionImage(51, 9, 'Model', { level: X });
    expect(await modelLevel(9)).toBe(2 | X);
  });

  it('adds nothing until it is scanned', async () => {
    await db.exec(`INSERT INTO "Model" VALUES (9, ${OWNER}, false, 2, NULL, NULL);`);
    await descriptionImage(52, 9, 'Model', { level: X, ingestion: 'Pending' });
    expect(await modelLevel(9)).toBe(2);
  });

  it('adds no safe level to a mature-only model', async () => {
    await db.exec(`
      INSERT INTO "Model" VALUES (10, ${OWNER}, false, ${R}, NULL, NULL);
      INSERT INTO "ModelVersion" VALUES (3, 10, ${R}, 'Published');
    `);
    await descriptionImage(54, 10, 'Model', { level: PG });
    expect((await modelLevel(10)) & SFW_LEVELS).toBe(0);
  });

  it('adds a mature level to a safe model (control)', async () => {
    await db.exec(`
      INSERT INTO "Model" VALUES (10, ${OWNER}, false, ${PG}, NULL, NULL);
      INSERT INTO "ModelVersion" VALUES (3, 10, ${PG}, 'Published');
    `);
    await descriptionImage(55, 10, 'Model', { level: R });
    expect(await modelLevel(10)).toBe(PG | R);
  });

  it('adds nothing when it is rated Blocked', async () => {
    await db.exec(`INSERT INTO "Model" VALUES (9, ${OWNER}, false, 2, NULL, NULL);`);
    await descriptionImage(53, 9, 'Model', { level: NsfwLevel.Blocked });
    expect(await modelLevel(9)).toBe(2);
  });
});

describe('a mature model whose .com face description holds an image', () => {
  async function comLevelsWithFaceImage(image: { level: number; ingestion?: string }) {
    await db.query(`INSERT INTO "Image" VALUES ($1, 1, $2, NULL, false, false, 'Scanned')`, [
      COVER_ID,
      PG,
    ]);
    await descriptionImage(60, MODEL_ID, 'ModelSfw', image);
    return (await modelLevel(MODEL_ID)) & SFW_LEVELS;
  }

  it('stays off .com while the image is not scanned', async () => {
    expect(await comLevelsWithFaceImage({ level: PG, ingestion: 'Pending' })).toBe(0);
  });

  it('stays off .com when the image is rated above .com', async () => {
    expect(await comLevelsWithFaceImage({ level: X })).toBe(0);
  });

  it('is listed on .com when the image is scanned PG', async () => {
    expect(await comLevelsWithFaceImage({ level: PG })).toBe(PG);
  });
});
