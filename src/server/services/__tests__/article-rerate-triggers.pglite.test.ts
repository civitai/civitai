import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import { deleteImageRows } from '@civitai/db-queries/content-deletion';
import { imageUseTablesSql } from '@civitai/db-queries/test/image-uses';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';

/**
 * The "Image" triggers that queue an article for a re-rate (`UpdateArticleImages`) when one of its
 * images is deleted or blocked outside the editor, over real rows and the real kept-delete hide.
 * Ids are invented.
 */

vi.setConfig({ hookTimeout: 60_000 });

const OWNER = 7;
const MODERATOR = { id: 8, isModerator: true };
const IMAGE = 2;
const OTHER = 3;
const CONNECTED = 40;
const COVERED = 41;
const BANNERED = 42;
const UNRELATED = 43;

const schemaDir = `${__dirname}/../../../../packages/civitai-db-schema/prisma`;
const read = (path: string) => readFileSync(`${schemaDir}/${path}`, 'utf8');
const PROGRAMMABILITY = read('programmability/article_image_rerate_triggers.sql');
const MIGRATION = read('migrations/20280109120000_article_rerate_image_triggers/migration.sql');
const KEPT_HIDE_TRIGGER = read(
  'migrations/20271203120000_image_kept_hide_marker_drop/migration.sql'
);

let pg: PGlite;
const db = pgliteKysely(() => pg);

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Article');
    CREATE TYPE "JobQueueType" AS ENUM (
      'PendingDelete', 'ImageStorageDelete', 'UpdateNsfwLevel', 'CdnAccessSync', 'BlockedImageDelete',
      'UpdateArticleImages'
    );
    CREATE TABLE "JobQueue" (
      "entityId" int NOT NULL, "entityType" "EntityType" NOT NULL, type "JobQueueType" NOT NULL,
      data jsonb, "createdAt" timestamp NOT NULL DEFAULT now(),
      UNIQUE ("entityType", "entityId", type)
    );
  `);
  await pg.exec(imageUseTablesSql);
  await applyCsamReportListing((sql) => pg.exec(sql));
  await pg.exec(`ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS metadata jsonb`);
  await pg.exec(`ALTER TABLE "Image" ADD COLUMN IF NOT EXISTS index int`);
  await pg.exec(KEPT_HIDE_TRIGGER);
  await pg.exec(`
    CREATE TABLE "Post" (id int PRIMARY KEY, "userId" int NOT NULL, "nsfwLevel" int NOT NULL DEFAULT 0,
      "publishedAt" timestamp, metadata jsonb);
    ALTER TABLE "Article" ADD COLUMN IF NOT EXISTS id int PRIMARY KEY;
    ALTER TABLE "ImageConnection" ADD COLUMN IF NOT EXISTS "entityId" int,
      ADD COLUMN IF NOT EXISTS "entityType" text;
    -- As in the real schema: a delete cascades the connections and clears the cover and banner.
    ALTER TABLE "Article"
      ADD FOREIGN KEY ("coverId") REFERENCES "Image"(id) ON DELETE SET NULL,
      ADD FOREIGN KEY ("bannerId") REFERENCES "Image"(id) ON DELETE SET NULL;
    ALTER TABLE "ImageConnection"
      ADD FOREIGN KEY ("imageId") REFERENCES "Image"(id) ON DELETE CASCADE;
  `);
  await pg.exec(MIGRATION);
});
afterAll(() => pg.close());

beforeEach(async () => {
  await pg.exec(`TRUNCATE "JobQueue", "Article", "Image", "Post", "Report", "ImageReport", "PostReport",
    "ModActivity", "User", "CsamReport", "CsamReportListedImage", "CsamQueueSetAside", "ImageConnection",
    "ServiceDealReviewImage", "ServiceDealReviewReport", "Appeal" CASCADE`);
  await pg.exec(`
    INSERT INTO "Image" (id, "userId", "nsfwLevel") VALUES (${IMAGE}, ${OWNER}, 8), (${OTHER}, ${OWNER}, 1);
    INSERT INTO "Article" (id, "coverId", "bannerId") VALUES
      (${CONNECTED}, NULL, NULL), (${COVERED}, ${IMAGE}, NULL), (${BANNERED}, NULL, ${IMAGE}),
      (${UNRELATED}, ${OTHER}, NULL);
    INSERT INTO "ImageConnection" ("imageId", "entityId", "entityType") VALUES
      (${IMAGE}, ${CONNECTED}, 'Article'), (${OTHER}, ${UNRELATED}, 'Article');
  `);
});

const queued = async () =>
  (
    await pg.query<{ entityId: number }>(
      `SELECT "entityId" FROM "JobQueue" WHERE type = 'UpdateArticleImages' ORDER BY 1`
    )
  ).rows.map((row) => row.entityId);
const setLevel = (level: number, id = IMAGE) =>
  pg.exec(`UPDATE "Image" SET "nsfwLevel" = ${level} WHERE id = ${id}`);

describe('an image deleted outside the editor', () => {
  it('is deleted, and queues every article that showed it: content, cover and banner', async () => {
    await pg.exec(`DELETE FROM "Image" WHERE id = ${IMAGE}`);

    expect((await pg.query(`SELECT 1 FROM "Image" WHERE id = ${IMAGE}`)).rows).toEqual([]);
    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });

  it("queues them through the owner's delete too", async () => {
    const { deleted } = await deleteImageRows(db, {
      ids: [IMAGE],
      actor: { id: OWNER, isModerator: false },
    });

    expect(deleted.map((row) => row.id)).toEqual([IMAGE]);
    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });

  it('re-dates a row already queued, so a run that read it first leaves it', async () => {
    await pg.exec(`INSERT INTO "JobQueue" ("entityId", "entityType", type, "createdAt", data)
      VALUES (${CONNECTED}, 'Article', 'UpdateArticleImages', '2020-01-01', '{"attempts": 2}')`);

    await pg.exec(`DELETE FROM "Image" WHERE id = ${IMAGE}`);

    const { rows } = await pg.query<{ createdAt: Date; data: unknown }>(
      `SELECT "createdAt", data FROM "JobQueue" WHERE "entityId" = ${CONNECTED}`
    );
    expect(rows[0].createdAt.getUTCFullYear()).toBeGreaterThan(2020);
    // A new image event gets a fresh set of retries.
    expect(rows[0].data).toBeNull();
  });
});

describe('an image whose level changes', () => {
  it('queues its articles when it is blocked', async () => {
    await setLevel(32);
    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });

  it.each([
    ['a vote raising it', 16],
    ['a re-rate lowering it', 1],
  ])('queues nothing for %s', async (_, level) => {
    await setLevel(level);
    expect(await queued()).toEqual([]);
  });

  it('queues nothing when it is unblocked', async () => {
    await setLevel(32);
    await pg.exec(`TRUNCATE "JobQueue"`);

    await setLevel(1);

    expect(await queued()).toEqual([]);
  });
});

describe("a kept delete's hide", () => {
  const hide = () =>
    deleteImageRows(db, { ids: [IMAGE], actor: MODERATOR, replay: { moderatorDelete: true } });

  it('blocks the image with its marker and queues no article', async () => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);

    expect((await hide()).hidden.map((row) => row.id)).toEqual([IMAGE]);

    const { rows } = await pg.query(
      `SELECT "nsfwLevel", metadata FROM "Image" WHERE id = ${IMAGE}`
    );
    expect(rows).toEqual([{ nsfwLevel: 32, metadata: { keptHide: expect.any(String) } }]);
    expect(await queued()).toEqual([]);
  });

  it.each([
    ['a block write', `"nsfwLevel" = 32, "blockedFor" = 'moderated'`],
    ['a review write', `"needsReview" = NULL`],
  ])('queues its articles when %s makes the hide a real block', async (_, set) => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    await hide();

    // trg_image_kept_hide_drop_marker drops the marker; the level stays Blocked.
    await pg.exec(`UPDATE "Image" SET ${set} WHERE id = ${IMAGE}`);

    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });

  it('queues no article for a write that keeps the marker', async () => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    await hide();

    await pg.exec(`UPDATE "Image" SET metadata = metadata || '{"note": 1}' WHERE id = ${IMAGE}`);

    expect(await queued()).toEqual([]);
  });

  it('queues its articles when the hide is lifted', async () => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    await hide();

    // The lift's write: the recorded columns back, the marker dropped.
    await pg.exec(`UPDATE "Image" SET ingestion = 'Scanned', "nsfwLevel" = 8, "blockedFor" = NULL,
      metadata = metadata - 'keptHide' WHERE id = ${IMAGE}`);

    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });

  it('queues its articles like a block when the kept-hide trigger is missing (control)', async () => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = 'csam' WHERE id = ${IMAGE}`);
    await pg.exec(`ALTER TABLE "Image" DISABLE TRIGGER trg_image_kept_hide_drop_marker`);
    try {
      await hide();
    } finally {
      await pg.exec(`ALTER TABLE "Image" ENABLE TRIGGER trg_image_kept_hide_drop_marker`);
    }

    expect(await queued()).toEqual([CONNECTED, COVERED, BANNERED]);
  });
});

describe('the migration', () => {
  it('carries the programmability copy', () => {
    const body = PROGRAMMABILITY.slice(
      PROGRAMMABILITY.indexOf('CREATE OR REPLACE FUNCTION queue_articles_for_image')
    );
    expect(MIGRATION).toContain(body.trim());
  });
});
