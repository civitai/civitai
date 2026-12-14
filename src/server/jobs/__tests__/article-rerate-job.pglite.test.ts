import { readFileSync } from 'fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

/**
 * An image deleted or blocked outside the editor, end to end over real rows: the "Image" triggers
 * queue its articles, and `rerateQueuedArticles` re-rates them with the real recompute, which never
 * takes an article out of Blocked. Ids are invented.
 */

const { isFlipt } = vi.hoisted(() => ({ isFlipt: vi.fn(async () => true) }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt,
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { Prisma } from '@prisma/client';
import {
  ARTICLE_RERATE_BATCH_SIZE,
  ARTICLE_RERATE_MAX_ATTEMPTS,
  jobQueueJobs,
  rerateQueuedArticles,
} from '~/server/jobs/job-queue';
import { logToAxiom } from '~/server/logging/client';
import { notifications } from '~/server/notifications/client';
import {
  recomputeArticleIngestionInTx,
  updateArticleImageScanStatus,
} from '~/server/services/article.service';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 30_000 });

const ARTICLE = 40;
const OWNER = 7;
const PG_IMAGE = 51;
const X_IMAGE = 52;
const COVER = 53;
const KEPT_HIDDEN = 54;

const schemaDir = `${__dirname}/../../../../packages/civitai-db-schema/prisma`;
const read = (path: string) => readFileSync(`${schemaDir}/${path}`, 'utf8');

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma(`
    CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published', 'Unpublished', 'UnpublishedViolation', 'Processing');
    CREATE TYPE "ArticleIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Blocked', 'Error', 'Rescan');
    CREATE TYPE "ImageIngestionStatus" AS ENUM ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "EntityModerationStatus" AS ENUM ('Pending', 'Succeeded', 'Failed', 'Expired', 'Canceled');
    CREATE TYPE "ReportReason" AS ENUM ('NSFW', 'TOSViolation');
    CREATE TYPE "ReportStatus" AS ENUM ('Pending', 'Actioned', 'Unactioned');
    CREATE TYPE "EntityType" AS ENUM ('Image', 'Post', 'Article');
    CREATE TYPE "JobQueueType" AS ENUM ('UpdateNsfwLevel', 'UpdateArticleImages');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, ingestion "ImageIngestionStatus" NOT NULL DEFAULT 'Scanned',
      "nsfwLevel" int NOT NULL DEFAULT 1, "blockedFor" text, "needsReview" text, url text NOT NULL DEFAULT 'u',
      "userId" int NOT NULL DEFAULT ${OWNER}, "tosViolation" boolean NOT NULL DEFAULT false,
      minor boolean NOT NULL DEFAULT false, poi boolean NOT NULL DEFAULT false, metadata jsonb DEFAULT '{}'
    );
    CREATE TABLE "JobQueue" (
      "entityId" int NOT NULL, "entityType" "EntityType" NOT NULL, type "JobQueueType" NOT NULL,
      data jsonb, "createdAt" timestamp(3) NOT NULL DEFAULT now(), PRIMARY KEY ("entityType", "entityId", type)
    );
    CREATE TABLE "Report" (id int PRIMARY KEY, reason "ReportReason" NOT NULL, status "ReportStatus" NOT NULL DEFAULT 'Pending');
    CREATE TABLE "ArticleReport" ("articleId" int NOT NULL, "reportId" int NOT NULL);
    CREATE TABLE "AccessToken" (
      id serial PRIMARY KEY, "resourceType" text NOT NULL, "resourceId" int NOT NULL, "revokedAt" timestamp(3)
    );
    CREATE TABLE "ImageConnection" (
      "imageId" int NOT NULL REFERENCES "Image"(id) ON DELETE CASCADE, "entityId" int NOT NULL,
      "entityType" text NOT NULL, PRIMARY KEY ("imageId", "entityType", "entityId"));
    CREATE TABLE "Article" (
      id int PRIMARY KEY, title text NOT NULL DEFAULT '', content text NOT NULL DEFAULT '',
      "userId" int NOT NULL DEFAULT ${OWNER}, "publishedAt" timestamp(3), status "ArticleStatus" NOT NULL,
      ingestion "ArticleIngestionStatus" NOT NULL,
      -- As on prod: no foreign key, so a deleted cover leaves "coverId" pointing at no row.
      "coverId" int UNIQUE,
      "bannerId" int UNIQUE REFERENCES "Image"(id) ON DELETE SET NULL,
      "nsfwLevel" int NOT NULL DEFAULT 0, "userNsfwLevel" int NOT NULL DEFAULT 1,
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
  await h.pg.exec(read('migrations/20271203120000_image_kept_hide_marker_drop/migration.sql'));
  await h.pg.exec(read('programmability/article_image_rerate_triggers.sql'));
}, 60_000);
afterAll(() => h.stop());

beforeEach(async () => {
  vi.clearAllMocks();
  isFlipt.mockResolvedValue(true);
  vi.mocked(notifications.createNotification).mockResolvedValue(undefined as never);
  dbMock.dbWrite.$transaction.mockImplementation(((fn: never, opts: never) =>
    h.prisma.$transaction(fn, opts)) as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$executeRaw as (...a: never[]) => unknown)(...args)) as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(((...args: never[]) =>
    (h.prisma.$queryRaw as (...a: never[]) => unknown)(...args)) as never);
  dbMock.dbRead.jobQueue.findMany.mockImplementation(((args: never) =>
    h.prisma.jobQueue.findMany(args)) as never);
  dbMock.dbRead.jobQueue.count.mockImplementation(((args: never) =>
    h.prisma.jobQueue.count(args)) as never);
  await h.pg.exec(`
    TRUNCATE "JobQueue", "ImageConnection", "Article", "Image" CASCADE;
    INSERT INTO "Image" (id, "nsfwLevel") VALUES (${PG_IMAGE}, 1), (${X_IMAGE}, 8);
  `);
});

/** A published article showing `images`, rated by them. */
const article = async ({
  images = [PG_IMAGE, X_IMAGE],
  coverId = null as number | null,
  bannerId = null as number | null,
  status = 'Published',
  ingestion = 'Scanned',
  nsfwLevel = 8,
} = {}) => {
  await h.pg.query(
    `INSERT INTO "Article" (id, status, ingestion, "coverId", "bannerId", "nsfwLevel", "publishedAt")
     VALUES ($1, $2, $3, $4, $5, $6, now())`,
    [ARTICLE, status, ingestion, coverId, bannerId, nsfwLevel]
  );
  for (const image of images)
    await h.pg.exec(`INSERT INTO "ImageConnection" VALUES (${image}, ${ARTICLE}, 'Article')`);
};
const state = async () =>
  (
    await h.pg.query<{ nsfwLevel: number; ingestion: string; status: string }>(
      `SELECT "nsfwLevel", ingestion, status FROM "Article" WHERE id = ${ARTICLE}`
    )
  ).rows[0];
const queued = async () =>
  (
    await h.pg.query<{ entityId: number }>(
      `SELECT "entityId" FROM "JobQueue" WHERE type = 'UpdateArticleImages' ORDER BY 1`
    )
  ).rows.map((row) => row.entityId);
/** The lift's write: the recorded columns back, the marker dropped. */
const liftHide = (id: number, level: number) =>
  h.pg.exec(`UPDATE "Image" SET ingestion = 'Scanned', "nsfwLevel" = ${level}, "blockedFor" = NULL,
    metadata = metadata - 'keptHide' WHERE id = ${id}`);
const deleteImage = (id: number) => h.pg.exec(`DELETE FROM "Image" WHERE id = ${id}`);
const axiomNamed = (name: string) =>
  vi.mocked(logToAxiom).mock.calls.filter(([entry]) => (entry as { name?: string }).name === name);

// A re-rate never takes an article out of Blocked: the rule this path ships with (PR #11915).
describe('an image deleted outside the editor', () => {
  it("lowers the article's rating when its only X image goes", async () => {
    await article();

    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
    expect(await queued()).toEqual([]);
    expect(axiomNamed('article-rerate')).toEqual([
      [
        expect.objectContaining({
          articleId: ARTICLE,
          payload: {
            before: { nsfwLevel: 8, ingestion: 'Scanned' },
            after: { nsfwLevel: 1, ingestion: 'Scanned' },
          },
        }),
      ],
    ]);
  });

  it('lowers it when its X cover goes', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel") VALUES (${COVER}, 8)`);
    await article({ images: [PG_IMAGE], coverId: COVER });

    await deleteImage(COVER);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
    const { rows } = await h.pg.query<{ coverId: number }>(
      `SELECT "coverId" FROM "Article" WHERE id = ${ARTICLE}`
    );
    expect(rows[0].coverId).toBe(COVER);
  });

  it('keeps an article Blocked when its blocked cover is purged', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor")
      VALUES (${COVER}, 32, 'Blocked', 'moderated')`);
    await article({ images: [PG_IMAGE], coverId: COVER, ingestion: 'Blocked', nsfwLevel: 32 });

    await deleteImage(COVER);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Blocked' });
    // Control: the recompute a save runs would unblock the same article.
    await h.prisma.$transaction((tx) => recomputeArticleIngestionInTx(tx, ARTICLE));
    expect(await state()).toMatchObject({ ingestion: 'Scanned' });
  });

  it('publishes a Processing article whose last pending image goes, as the reconcile job would', async () => {
    await h.pg.exec(`UPDATE "Image" SET ingestion = 'Pending' WHERE id = ${X_IMAGE}`);
    await article({ status: 'Processing', ingestion: 'Pending', nsfwLevel: 1 });

    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ status: 'Published', ingestion: 'Scanned' });
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  it('rates an article holding a kept-hidden image as if that image were deleted', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
    await article({ images: [PG_IMAGE, X_IMAGE, KEPT_HIDDEN] });

    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();

    // With the hidden image really deleted too, only the PG image is left.
    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
  });

  it.each(['coverId', 'bannerId'] as const)(
    'rates an article whose kept-hidden %s as if that image were deleted',
    async (slot) => {
      await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
        VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
      await article({ [slot]: KEPT_HIDDEN });

      await deleteImage(X_IMAGE);
      await rerateQueuedArticles();

      expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
    }
  );

  it('blocks an article rated without a hidden cover once the hide is made a real block', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
    await article({ coverId: KEPT_HIDDEN });
    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();
    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });

    // A later block write: the marker dropped, the level left at Blocked.
    await h.pg.exec(`UPDATE "Image" SET "blockedFor" = 'moderated', metadata = metadata - 'keptHide'
      WHERE id = ${KEPT_HIDDEN}`);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ ingestion: 'Blocked' });
  });

  it('raises the rating back when a hide it was rated without is lifted', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
    await article({ images: [PG_IMAGE, X_IMAGE, KEPT_HIDDEN] });
    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();
    expect(await state()).toMatchObject({ nsfwLevel: 1 });

    await liftHide(KEPT_HIDDEN, 8);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 8, ingestion: 'Scanned' });
  });

  it('leaves an article at the right level when a hide is lifted with no other change', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
    await article({ images: [PG_IMAGE, KEPT_HIDDEN], nsfwLevel: 1 });

    await liftHide(KEPT_HIDDEN, 4);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 4, ingestion: 'Scanned' });
  });

  it('never unblocks an article when a hide is lifted', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);
    await article({ images: [PG_IMAGE, KEPT_HIDDEN], ingestion: 'Blocked', nsfwLevel: 32 });

    await liftHide(KEPT_HIDDEN, 1);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ ingestion: 'Blocked' });
    // Control: the recompute a save runs would unblock the same article.
    await h.prisma.$transaction((tx) => recomputeArticleIngestionInTx(tx, ARTICLE));
    expect(await state()).toMatchObject({ ingestion: 'Scanned' });
  });

  it('drops the row of an article deleted before the run', async () => {
    await article();
    await deleteImage(X_IMAGE);
    await h.pg.exec(`DELETE FROM "Article" WHERE id = ${ARTICLE}`);

    await rerateQueuedArticles();

    expect(await queued()).toEqual([]);
  });
});

describe('an image blocked outside the editor', () => {
  it('blocks the article', async () => {
    await article();

    await h.pg
      .exec(`UPDATE "Image" SET ingestion = 'Blocked', "nsfwLevel" = 32, "blockedFor" = 'moderated'
      WHERE id = ${X_IMAGE}`);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ ingestion: 'Blocked' });
  });
});

describe('the job waits, rows kept', () => {
  it('while the flag is off', async () => {
    isFlipt.mockResolvedValue(false);
    await article();

    await deleteImage(X_IMAGE);
    await rerateQueuedArticles();

    expect(await state()).toMatchObject({ nsfwLevel: 8 });
    expect(await queued()).toEqual([ARTICLE]);
  });

  it('loudly, while the kept-hide trigger is off', async () => {
    await article();
    await deleteImage(X_IMAGE);

    await h.pg.exec(`ALTER TABLE "Image" DISABLE TRIGGER trg_image_kept_hide_drop_marker`);
    try {
      await rerateQueuedArticles();
    } finally {
      await h.pg.exec(`ALTER TABLE "Image" ENABLE TRIGGER trg_image_kept_hide_drop_marker`);
    }

    expect(await state()).toMatchObject({ nsfwLevel: 8 });
    expect(await queued()).toEqual([ARTICLE]);
    expect(axiomNamed('article-rerate-paused')).toHaveLength(1);
  });
});

describe('the queue', () => {
  it("leaves another type's Article row alone", async () => {
    await article();
    await h.pg.exec(`INSERT INTO "JobQueue" ("entityId", "entityType", type)
      VALUES (${ARTICLE}, 'Article', 'UpdateNsfwLevel')`);

    await rerateQueuedArticles();

    const { rows } = await h.pg.query(`SELECT type FROM "JobQueue"`);
    expect(rows).toEqual([{ type: 'UpdateNsfwLevel' }]);
  });

  it('takes the cap a run, logs the overflow as an error, and leaves the rest in order', async () => {
    await h.pg.exec(`INSERT INTO "JobQueue" ("entityId", "entityType", type, "createdAt")
      SELECT g, 'Article', 'UpdateArticleImages', now() + g * interval '1 ms'
      FROM generate_series(1000, ${1000 + ARTICLE_RERATE_BATCH_SIZE}) g`);

    await rerateQueuedArticles();

    expect(await queued()).toEqual([1000 + ARTICLE_RERATE_BATCH_SIZE]);
    expect(axiomNamed('article-rerate-overflow')).toEqual([
      [
        expect.objectContaining({
          type: 'error',
          payload: { depth: ARTICLE_RERATE_BATCH_SIZE + 1, cap: ARTICLE_RERATE_BATCH_SIZE },
        }),
      ],
    ]);
  });
});

describe('update-nsfw-levels', () => {
  const job = jobQueueJobs.find((j) => j.name === 'update-nsfw-levels')!;

  it('re-rates the queued articles even when its shared batch fails', async () => {
    await article();
    await deleteImage(X_IMAGE);
    dbMock.dbRead.jobQueue.findMany.mockRejectedValueOnce(new Error('replica down'));

    await expect(job.run({} as Parameters<typeof job.run>[0]).result).rejects.toThrow(
      'replica down'
    );

    expect(await state()).toMatchObject({ nsfwLevel: 1 });
    expect(await queued()).toEqual([]);
  });
});

describe('a failed re-rate', () => {
  const lockTimeout = new Prisma.PrismaClientKnownRequestError('lock timeout', {
    code: 'P2010',
    clientVersion: 'test',
    meta: { code: '55P03' },
  });
  const row = async () =>
    (
      await h.pg.query<{ data: unknown; createdAt: Date }>(
        `SELECT data, "createdAt" FROM "JobQueue" WHERE "entityId" = ${ARTICLE}`
      )
    ).rows[0];
  const queueFailed = async (data: unknown = null) => {
    await article();
    await h.pg.query(
      `INSERT INTO "JobQueue" ("entityId", "entityType", type, "createdAt", data)
       VALUES ($1, 'Article', 'UpdateArticleImages', '2020-01-01', $2)`,
      [ARTICLE, data === null ? null : JSON.stringify(data)]
    );
  };

  it('keeps the row and counts the attempt', async () => {
    await queueFailed();
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(new Error('boom'));

    await rerateQueuedArticles();

    expect(await row()).toMatchObject({ data: { attempts: 1 } });
    expect(axiomNamed('article-rerate-failed')).toHaveLength(1);
  });

  it(`drops the row with an error on attempt ${ARTICLE_RERATE_MAX_ATTEMPTS}`, async () => {
    await queueFailed({ attempts: ARTICLE_RERATE_MAX_ATTEMPTS - 1 });
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(new Error('boom'));

    await rerateQueuedArticles();

    expect(await row()).toBeUndefined();
    expect(axiomNamed('article-rerate-dropped')).toEqual([
      [expect.objectContaining({ type: 'error', articleId: ARTICLE })],
    ]);
  });

  it.each([
    ['a retry', null],
    ['a drop', { attempts: ARTICLE_RERATE_MAX_ATTEMPTS - 1 }],
  ])('keeps a row queued again during the failed run, its count cleared (%s)', async (_, data) => {
    await queueFailed(data);
    dbMock.dbWrite.$transaction.mockImplementationOnce(async () => {
      // The trigger's upsert, from an image change landing mid-run.
      await h.pg.exec(`UPDATE "JobQueue" SET "createdAt" = clock_timestamp(), data = NULL
        WHERE "entityId" = ${ARTICLE}`);
      throw new Error('boom');
    });

    await rerateQueuedArticles();

    expect(await row()).toMatchObject({ data: null });
  });

  it('re-dates the row on a lock miss, its count untouched, however often it has failed', async () => {
    await queueFailed({ attempts: ARTICLE_RERATE_MAX_ATTEMPTS - 1 });
    dbMock.dbWrite.$transaction.mockRejectedValueOnce(lockTimeout);

    await rerateQueuedArticles();

    const after = await row();
    expect(after.data).toEqual({ attempts: ARTICLE_RERATE_MAX_ATTEMPTS - 1 });
    expect(after.createdAt.getUTCFullYear()).toBeGreaterThan(2020);
  });
});

describe('a scan or editor save', () => {
  const hideCover = () =>
    h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${COVER}, 32, 'Blocked', 'moderated', '{"keptHide": "h1"}')`);

  it.each(['coverId', 'bannerId'] as const)(
    'rates an article whose %s a kept delete hid as it rates one whose image was deleted',
    async (slot) => {
      await article({ images: [PG_IMAGE], nsfwLevel: 1 });
      await updateArticleImageScanStatus([ARTICLE]);
      const deleted = await state();

      await h.pg.exec(`DELETE FROM "Article"; DELETE FROM "ImageConnection";`);
      await hideCover();
      await article({ images: [PG_IMAGE], [slot]: COVER, nsfwLevel: 1 });
      await updateArticleImageScanStatus([ARTICLE]);

      expect(deleted).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
      expect(await state()).toEqual(deleted);
    }
  );

  it('rates an article whose cover row is gone as one with no cover', async () => {
    await article({ images: [PG_IMAGE], coverId: COVER, nsfwLevel: 8, ingestion: 'Pending' });

    await updateArticleImageScanStatus([ARTICLE]);

    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion: 'Scanned' });
  });

  it.each([
    ['rates an article without a content image a kept delete hid', '{"keptHide": "h1"}', 'Scanned'],
    ['still blocks on a blocked content image without the marker', '{}', 'Blocked'],
  ])('%s', async (_name, metadata, ingestion) => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor", metadata)
      VALUES (${KEPT_HIDDEN}, 32, 'Blocked', 'moderated', '${metadata}')`);
    await article({ images: [PG_IMAGE, KEPT_HIDDEN], nsfwLevel: 1, ingestion: 'Pending' });

    await updateArticleImageScanStatus([ARTICLE]);

    expect(await state()).toMatchObject({ nsfwLevel: 1, ingestion });
  });

  it('waits on an unscanned image that carries the marker', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, metadata)
      VALUES (${KEPT_HIDDEN}, 0, 'Pending', '{"keptHide": "h1"}')`);
    await article({ images: [PG_IMAGE, KEPT_HIDDEN], nsfwLevel: 1, ingestion: 'Pending' });

    await updateArticleImageScanStatus([ARTICLE]);

    expect(await state()).toMatchObject({ ingestion: 'Pending' });
  });

  it('still counts a cover blocked without a kept delete', async () => {
    await h.pg.exec(`INSERT INTO "Image" (id, "nsfwLevel", ingestion, "blockedFor")
      VALUES (${COVER}, 32, 'Blocked', 'moderated')`);
    await article({ images: [PG_IMAGE], coverId: COVER, nsfwLevel: 1 });

    await updateArticleImageScanStatus([ARTICLE]);

    expect(await state()).toMatchObject({ nsfwLevel: 32, ingestion: 'Blocked' });
  });
});
