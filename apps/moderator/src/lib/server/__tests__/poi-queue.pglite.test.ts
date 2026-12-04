import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { HELD_TAB_TABLE_SQL } from '../../../test/held-image-tables';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/**
 * The PoI queue grouped by model, a model's slice of it, and its Dismiss: out of the queue with the
 * PoI flag, rating and review tags left exactly as they were.
 */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));

vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
// Process boundaries: Meilisearch, Redis, the CDN and the reindex queues.
const createNotification = vi.fn(async (_input: { key: string }) => undefined);
vi.mock('../notifications', () => ({ getNotifications: () => ({ createNotification }) }));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn(), syncSearchIndexBulk: vi.fn() }));
vi.mock('../redis', () => ({ getRedis: () => ({ get: async () => '[]' }) }));
vi.mock('../cache', () => ({ bustImageTagCaches: vi.fn(async () => undefined) }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));

const { getReviewQueueByModel, getImageReviewQueue } = await import('../image-review.service');
const { dismissFromPoiQueue } = await import('../image-moderation.service');

const ALL_LEVELS = 63;
const POI_MODEL = 1;
const CHECKPOINT = 2;

let pg: PGlite;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(CSAM_LINK_TABLES_SQL);
  await pg.exec(WITHHELD_TABLES_SQL);
  await pg.exec(HELD_TAB_TABLE_SQL);
  await pg.exec(`
    ALTER TABLE "User" ADD username TEXT, ADD "deletedAt" TIMESTAMP;
    ALTER TABLE "Post" ADD title TEXT;
    ALTER TABLE "Model" ADD name TEXT, ADD type TEXT, ADD poi BOOLEAN NOT NULL DEFAULT false;
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL DEFAULT 'u', type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 4, width INTEGER, height INTEGER, "mimeType" TEXT,
      "needsReview" TEXT, minor BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "modelRestricted" BOOLEAN NOT NULL DEFAULT false, "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
      "blockedFor" TEXT, ingestion TEXT NOT NULL DEFAULT 'Scanned', metadata JSONB, meta JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "postId" INTEGER, "userId" INTEGER NOT NULL DEFAULT 7,
      "pHash" BIGINT
    );
    CREATE TABLE "ImageResourceNew" ("imageId" INTEGER, "modelVersionId" INTEGER, PRIMARY KEY ("imageId", "modelVersionId"));
    CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
    CREATE TABLE "Tag" (id INTEGER PRIMARY KEY, name TEXT, "nsfwLevel" INTEGER, type TEXT);
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, activity TEXT NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
    CREATE TABLE "ComicPanel" ("projectId" INTEGER, "imageId" INTEGER);
    CREATE TABLE "ModerationRule" ("id" INTEGER PRIMARY KEY, "action" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true);
    CREATE TABLE "ModerationRuleVersion" (id SERIAL PRIMARY KEY, "ruleId" INTEGER NOT NULL, action TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS "Appeal" (id SERIAL PRIMARY KEY, "entityType" TEXT, "entityId" INTEGER, status TEXT);
    CREATE TABLE IF NOT EXISTS "JobQueue" (type TEXT, "entityType" TEXT, "entityId" INTEGER, "createdAt" TIMESTAMP(3) DEFAULT now(), PRIMARY KEY (type, "entityType", "entityId"));
    INSERT INTO "ModerationRule" (id, action) VALUES (1, 'Hold'), (2, 'Block');
    INSERT INTO "User" (id, username) VALUES (7, 'uploader');
    INSERT INTO "Model" (id, name, type, poi) VALUES (${POI_MODEL}, 'Some Actor', 'LORA', true), (${CHECKPOINT}, 'Base', 'Checkpoint', false);
    INSERT INTO "ModelVersion" (id, "modelId") VALUES (11, ${POI_MODEL}), (12, ${POI_MODEL}), (21, ${CHECKPOINT});
    INSERT INTO "Tag" (id, name, "nsfwLevel", type) VALUES (5, 'celebrity', 4, 'Moderation');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

afterAll(async () => {
  dbHandle.current = null;
  await pg?.close();
});

beforeEach(async () => {
  await pg.exec(`
    TRUNCATE "Image", "ImageResourceNew", "ImageTagForReview", "ModActivity";
    INSERT INTO "Image" (id, "needsReview", poi) VALUES
      (1, 'poi', true), (2, 'poi', true), (3, 'poi', true), (4, 'poi', true), (5, 'minor', false);
    -- 1 and 2: two versions of the PoI model, 2 also the checkpoint; 3 only the checkpoint; 4 none.
    INSERT INTO "ImageResourceNew" VALUES (1, 11), (2, 12), (2, 21), (3, 21), (5, 11);
    INSERT INTO "ImageTagForReview" VALUES (1, 5);
  `);
});

const versionOf = async (id: number) =>
  (await pg.query<{ v: string }>(`SELECT xmin::text v FROM "Image" WHERE id = ${id}`)).rows[0].v;

describe('the PoI queue by model', () => {
  it('counts each image under every model it was made with, PoI models first', async () => {
    const { models, unlinked, truncated } = await getReviewQueueByModel({
      needsReview: 'poi',
      browsingLevel: ALL_LEVELS,
    });

    expect(models.map(({ modelId, images, poi }) => ({ modelId, images, poi }))).toEqual([
      { modelId: POI_MODEL, images: 2, poi: true },
      { modelId: CHECKPOINT, images: 2, poi: false },
    ]);
    expect(unlinked).toBe(1);
    expect(truncated).toBe(false);
  });

  it("lists a model's images, or the ones with no model, as its row counted them", async () => {
    const ids = async (modelId: number | 'none') =>
      (
        await getImageReviewQueue({
          needsReview: 'poi',
          browsingLevel: ALL_LEVELS,
          modelId,
          limit: 50,
        })
      ).items.map((i) => i.id);

    expect(await ids(POI_MODEL)).toEqual([2, 1]);
    expect(await ids(CHECKPOINT)).toEqual([3, 2]);
    expect(await ids('none')).toEqual([4]);
  });
});

describe('dismissFromPoiQueue', () => {
  it('takes the image out of the queue and leaves its flag, rating and review tags', async () => {
    const result = await dismissFromPoiQueue({
      imageId: 1,
      version: await versionOf(1),
      userId: 9,
      csamReview: false,
    });

    expect(result).toEqual({ ok: true, keptBlocked: false });
    const { rows } = await pg.query(
      `SELECT "needsReview", poi, "nsfwLevel", ingestion FROM "Image" WHERE id = 1`
    );
    expect(rows[0]).toEqual({ needsReview: null, poi: true, nsfwLevel: 4, ingestion: 'Scanned' });
    expect(
      (await pg.query(`SELECT 1 FROM "ImageTagForReview" WHERE "imageId" = 1`)).rows
    ).toHaveLength(1);
    expect(
      (await pg.query(`SELECT "userId", activity FROM "ModActivity" WHERE "entityId" = 1`)).rows
    ).toEqual([{ userId: 9, activity: 'poiQueueDismiss' }]);
  });

  it('refuses an image written since it was shown, and changes nothing', async () => {
    const shown = await versionOf(1);
    await pg.exec(`UPDATE "Image" SET "nsfwLevel" = 8 WHERE id = 1`);

    expect(
      await dismissFromPoiQueue({ imageId: 1, version: shown, userId: 9, csamReview: false })
    ).toEqual({ ok: false, reason: 'changed' });
    expect((await pg.query(`SELECT "needsReview" FROM "Image" WHERE id = 1`)).rows[0]).toEqual({
      needsReview: 'poi',
    });
    expect((await pg.query(`SELECT 1 FROM "ModActivity"`)).rows).toHaveLength(0);
  });

  // Deliberate (civitai/civitai#11540): a lift keeps a rule's Hold unless the review being cleared is
  // the Hold's own, and the PoI dismiss is a lift.
  it.each([
    ['keeps an image a Hold rule still holds under that Hold', 1, 'modRule'],
    ['publishes as before under a deleted rule', 99, null],
  ])('%s', async (_, ruleId, needsReview) => {
    await pg.query(
      `UPDATE "Image" SET metadata = jsonb_build_object('ruleId', $1::int, 'ruleReason', 'held') WHERE id = 1`,
      [ruleId]
    );
    expect(
      await dismissFromPoiQueue({
        imageId: 1,
        version: await versionOf(1),
        userId: 9,
        csamReview: false,
      })
    ).toEqual({ ok: true, keptBlocked: false });
    expect(
      (await pg.query(`SELECT "needsReview", metadata FROM "Image" WHERE id = 1`)).rows[0]
    ).toEqual({ needsReview, metadata: { ruleId, ruleReason: 'held' } });
  });

  it('applies the Block of a rule whose current action is Block, and tells the owner', async () => {
    createNotification.mockClear();
    await pg.query(
      `UPDATE "Image" SET metadata = jsonb_build_object('ruleId', 2, 'ruleReason', 'held') WHERE id = 1`
    );
    expect(
      await dismissFromPoiQueue({
        imageId: 1,
        version: await versionOf(1),
        userId: 9,
        csamReview: false,
      })
    ).toEqual({ ok: true, keptBlocked: true });
    expect(
      (
        await pg.query(
          `SELECT ingestion, "blockedFor", "nsfwLevel", "needsReview", metadata FROM "Image" WHERE id = 1`
        )
      ).rows[0]
    ).toEqual({
      ingestion: 'Blocked',
      blockedFor: 'moderated',
      nsfwLevel: 32,
      needsReview: null,
      metadata: { ruleId: 2, ruleReason: 'held' },
    });
    expect(createNotification.mock.calls.map(([input]) => input.key)).toEqual(['image-block:1']);
  });

  it('refuses an image in another queue', async () => {
    expect(
      await dismissFromPoiQueue({
        imageId: 5,
        version: await versionOf(5),
        userId: 9,
        csamReview: false,
      })
    ).toEqual({ ok: false, reason: 'changed' });
    expect((await pg.query(`SELECT "needsReview" FROM "Image" WHERE id = 5`)).rows[0]).toEqual({
      needsReview: 'minor',
    });
  });
});
