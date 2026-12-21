import {
  createCivitaiClient,
  invokeVideoMetadataStepTemplate,
  submitWorkflow,
} from '@civitai/orchestration-client';
import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Flipt from '~/server/flipt/client';
import type * as Orchestrator from '~/server/services/orchestrator/orchestrator.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { readFileSync } from 'fs';
import path from 'path';
import type { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { imageReviewedSql, isImageReviewed } from '~/server/common/image-visibility';

// The real writes that replace or drop scanJobs.error / lastFailure, run in SQL: each must keep a
// permanent failure on record, or a locked rating on the Error row would count as reviewed.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockCreateImageIngestionRequest } = vi.hoisted(() => ({
  mockCreateImageIngestionRequest: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/orchestrator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Orchestrator>()),
  createImageIngestionRequest: mockCreateImageIngestionRequest,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof Flipt>()),
  isFlipt: vi.fn(async () => false),
}));
// The cron's writes run only in prod, and with isProd on `~/env/client` demands NEXT_PUBLIC_* at
// import; it is the module that throws, so it is not spread.
vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    NEXT_PUBLIC_CIVITAI_LINK: 'http://localhost:3000',
  },
  formatErrors: () => [],
}));
vi.mock('~/env/other', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isProd: true,
}));
setEnv({
  IMAGE_SCANNING_MAX_PER_RUN: 100,
  IMAGE_SCANNING_RETRY_DELAY: 5,
  IMAGE_SCANNING_PENDING_TIMEOUT: 60,
});

const { ingestImage } = await import('~/server/services/image.service');
const { ingestImages } = await import('~/server/jobs/image-ingestion');
const { markImageScanError } = await import('~/server/services/image-scan-pipeline');
const { queueNeverScannedRescan, neverScannedImageSql } = await import(
  '~/server/services/judge-collection-rescan.service'
);
const { effectiveScanFailureClass } = await import('~/server/services/image-scan-failure');
const { createImageIngestionRequest } = await vi.importActual<typeof Orchestrator>(
  '~/server/services/orchestrator/orchestrator.service'
);

let pg: PGlite;
const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "ArticleStatus" AS ENUM ('Draft', 'Published');
    CREATE TYPE "JobQueueType" AS ENUM ('ImageScan');
    CREATE TYPE "EntityType" AS ENUM ('Image');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text, type text DEFAULT 'image', width int, height int, meta jsonb,
      "scanRequestedAt" timestamp(3), "createdAt" timestamp(3) NOT NULL,
      ingestion "ImageIngestionStatus" NOT NULL, "scanJobs" jsonb, "userId" int,
      "nsfwLevelLocked" boolean NOT NULL DEFAULT TRUE, metadata jsonb, "blockedFor" text,
      "nsfwLevel" int NOT NULL DEFAULT 1, "scannedAt" timestamp(3), "postId" int, "needsReview" text,
      "updatedAt" timestamp(3)
    );
    CREATE TABLE "Post" (id int PRIMARY KEY, "collectionId" int);
    CREATE TABLE "ImageConnection" ("imageId" int, "entityType" text, "entityId" int);
    CREATE TABLE "Article" (id int PRIMARY KEY, status "ArticleStatus");
    CREATE TABLE "JobQueue" (type "JobQueueType", "entityType" "EntityType", "entityId" int);
    -- Read by a blocking scan's write: a pending appeal keeps its review.
    CREATE TYPE "AppealStatus" AS ENUM ('Pending', 'Approved', 'Rejected');
    CREATE TABLE "Appeal" ("entityType" "EntityType", "entityId" int, status "AppealStatus");
  `);
  // The feed trigger's own copy of the reviewed rule, taken from the file the database runs.
  const triggers = readFileSync(
    path.resolve(
      __dirname,
      '../../../../packages/civitai-db-schema/prisma/programmability/image_post_triggers.sql'
    ),
    'utf8'
  );
  const start = triggers.indexOf('CREATE OR REPLACE FUNCTION image_row_public(');
  await pg.exec(triggers.slice(start, triggers.indexOf('$$;', start) + 3));
  const raw = pgliteRaw(pg);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Image", "JobQueue", "Post"`);
  mockCreateImageIngestionRequest.mockReset();
  dbMock.dbRead.$queryRaw.mockReset();
});

const url = (id: number) => `aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${id}/a.png`;
const permanent = { failureType: 'send-fail', failureClass: 'permanent', reason: 'bad media' };
const transient = { failureType: 'send-fail', failureClass: 'transient', reason: 'try again' };

/** An image with a locked rating, queued for the ingest cron. */
const insert = async (
  id: number,
  scanJobs: object,
  { ingestion = 'Error', requestedAgo = 30 * 60 * 1000, createdAgo = 2 * HOUR } = {}
) => {
  await pg.query(
    `INSERT INTO "Image" (id, url, width, height, "createdAt", "scanRequestedAt", ingestion, "scanJobs")
     VALUES ($1, $2, 100, 100, $3, $4, $5, $6)`,
    [id, url(id), ago(createdAgo), ago(requestedAgo), ingestion, scanJobs]
  );
  await pg.query(
    `INSERT INTO "JobQueue" (type, "entityType", "entityId") VALUES ('ImageScan', 'Image', $1)`,
    [id]
  );
};

type Failure = { failureClass?: string };
type StoredScanJobs = { error?: Failure; lastFailure?: Failure; permanentFailure?: boolean };

const stored = async (id: number) => {
  const reviewed = imageReviewedSql();
  return (
    await pg.query<{ ingestion: string; scanJobs: StoredScanJobs; reviewed: boolean }>(
      `SELECT ingestion, "scanJobs", ${reviewed.text} AS reviewed FROM "Image" i WHERE id = $${
        reviewed.values.length + 1
      }`,
      [...reviewed.values, id]
    )
  ).rows[0];
};

const runCron = async (ids: number[]) => {
  dbMock.dbRead.$queryRaw.mockResolvedValueOnce(ids.map((entityId) => ({ entityId })) as never);
  await ingestImages.run({} as never).result;
};

const submit = (id: number) =>
  ingestImage({ image: { id, url: url(id), type: 'image', width: 100, height: 100 } });
const submitSucceeds = () =>
  mockCreateImageIngestionRequest.mockResolvedValue({
    data: { id: 'wf-resubmit' },
    error: undefined,
    status: 200,
    useImageScanning: false,
  });
const submitFails = (status: number) =>
  mockCreateImageIngestionRequest.mockResolvedValue({
    data: undefined,
    error: { title: 'Server Error', status },
    status,
    useImageScanning: false,
  });
const callbackFails = (id: number) =>
  markImageScanError({
    workflowId: 'wf-late',
    imageId: id,
    status: 'failed',
    failureType: 'job-failed',
    failedSteps: [],
    reason: 'connection reset',
  });

describe('a permanent scan failure on a row with a locked rating', () => {
  it('survives the cron flipping an exhausted Rescan row to Error', async () => {
    await insert(
      1,
      { retryCount: 9, workflowId: 'wf-first', lastFailure: permanent },
      { ingestion: 'Rescan', requestedAgo: 2 * HOUR }
    );

    await runCron([1]);

    const row = await stored(1);
    expect(row.ingestion).toBe('Error');
    expect(row.scanJobs.lastFailure).toBeUndefined();
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });

  it('survives the cron aging a Pending row out to Error', async () => {
    await insert(
      2,
      { retryCount: 0, workflowId: 'wf-first', lastFailure: permanent },
      { ingestion: 'Pending', createdAgo: 8 * HOUR }
    );

    await runCron([2]);

    const row = await stored(2);
    expect(row.ingestion).toBe('Error');
    expect(row.scanJobs.lastFailure).toBeUndefined();
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });

  it('survives a second re-submit replacing lastFailure', async () => {
    await insert(3, { retryCount: 1, error: transient, lastFailure: permanent });
    submitSucceeds();

    await submit(3);

    const row = await stored(3);
    expect(row.scanJobs.lastFailure?.failureClass).toBe('transient');
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });

  it('survives a later submit failure replacing error', async () => {
    await insert(4, { retryCount: 1, error: permanent });
    submitFails(500);

    await submit(4);

    const row = await stored(4);
    expect(row.ingestion).toBe('Error');
    expect(row.scanJobs.error?.failureClass).not.toBe('permanent');
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });

  it('survives a later scan callback failure replacing error', async () => {
    await insert(5, { retryCount: 1, error: permanent });

    await callbackFails(5);

    const row = await stored(5);
    expect(row.scanJobs.error?.failureClass).not.toBe('permanent');
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });
});

describe('a rescan of a Scanned image that ends without a verdict', () => {
  /** A Rescan row the rescan marked as Scanned before; `rated: false` was Scanned with no scan. */
  const insertRescan = async (id: number, { marked = true, rated = true, retryCount = 0 } = {}) => {
    await insert(
      id,
      { retryCount, workflowId: 'wf-first', ...(marked && { rescanOfScanned: true }) },
      { ingestion: 'Rescan', requestedAgo: 2 * HOUR }
    );
    if (rated) await pg.query(`UPDATE "Image" SET "scannedAt" = $1 WHERE id = $2`, [ago(HOUR), id]);
  };
  const marker = async (id: number) =>
    ((await stored(id)).scanJobs as { rescanOfScanned?: boolean }).rescanOfScanned;
  /** Back to never scanned: the judge-collection flows send it to the scan again. */
  const neverScanned = async (id: number) => {
    const sql = neverScannedImageSql('i');
    return (
      await pg.query<{ never: boolean }>(
        `SELECT ${sql.text} AS never FROM "Image" i WHERE id = $${sql.values.length + 1}`,
        [...sql.values, id]
      )
    ).rows[0].never;
  };

  it('goes back to Scanned on a permanent submit failure, and drops the marker', async () => {
    await insertRescan(30);
    submitFails(400);
    await submit(30);
    expect((await stored(30)).ingestion).toBe('Scanned');
    expect(await marker(30)).toBeUndefined();
    expect(await neverScanned(30)).toBe(true);
  });

  it('goes to Error on a permanent submit failure when it was never rated, or never marked', async () => {
    await insertRescan(31, { rated: false });
    await insertRescan(32, { marked: false });
    submitFails(400);
    await submit(31);
    await submit(32);
    expect((await stored(31)).ingestion).toBe('Error');
    expect(await marker(31)).toBeUndefined();
    expect((await stored(32)).ingestion).toBe('Error');
  });

  it('keeps Rescan and the marker on a transient submit failure', async () => {
    await insertRescan(33);
    submitFails(429);
    await submit(33);
    expect((await stored(33)).ingestion).toBe('Rescan');
    expect(await marker(33)).toBe(true);
  });

  describe('through the real rescan, submit and callback', () => {
    /** A Scanned image with an earlier rating and no scan workflow, sent to rescan and submitted. */
    const rescanAndSubmit = async (id: number) => {
      await pg.query(
        `INSERT INTO "Image" (id, url, width, height, "createdAt", ingestion, "scannedAt", "postId")
         VALUES ($1, $2, 100, 100, $3, 'Scanned', $3, 1)`,
        [id, url(id), ago(2 * HOUR)]
      );
      await pg.query(`INSERT INTO "Post" (id) VALUES (1) ON CONFLICT DO NOTHING`);
      await queueNeverScannedRescan([id], Prisma.sql`TRUE`);
      submitSucceeds();
      await submit(id);
    };
    const callbackFails = (id: number, reason: string) =>
      markImageScanError({
        workflowId: 'wf-resubmit',
        imageId: id,
        status: 'failed',
        failureType: 'job-failed',
        failedSteps: [],
        reason,
      });

    it('goes back to Scanned on a permanent failure, and drops the marker', async () => {
      await rescanAndSubmit(37);
      expect((await stored(37)).ingestion).toBe('Rescan');
      expect(await marker(37)).toBe(true);

      await callbackFails(37, 'corrupt media');

      expect((await stored(37)).ingestion).toBe('Scanned');
      expect(await marker(37)).toBeUndefined();
      expect(await neverScanned(37)).toBe(true);
    });

    it('stays Scanned when a late failure from an earlier send arrives after the restore', async () => {
      await rescanAndSubmit(40);
      await callbackFails(40, 'corrupt media');
      const restored = await stored(40);
      expect(restored.ingestion).toBe('Scanned');

      for (const failureType of ['job-failed', 'processing-failed'])
        await markImageScanError({
          workflowId: 'wf-earlier',
          imageId: 40,
          status: 'failed',
          failureType,
          failedSteps: [],
          reason: 'connection reset',
        });

      expect(await stored(40)).toEqual(restored);
      expect(await neverScanned(40)).toBe(true);
    });

    it('stays in Rescan with its marker on a transient failure, for the cron to re-send', async () => {
      await rescanAndSubmit(38);

      await callbackFails(38, 'connection reset');

      expect((await stored(38)).ingestion).toBe('Rescan');
      expect(await marker(38)).toBe(true);
      expect((await stored(38)).scanJobs).toMatchObject({ workflowId: 'wf-resubmit' });
    });
  });

  it('goes back to Scanned when the cron gives up on it, unless it was never rated', async () => {
    await insertRescan(35, { retryCount: 9 });
    await insertRescan(36, { retryCount: 9, rated: false });
    await runCron([35, 36]);
    expect((await stored(35)).ingestion).toBe('Scanned');
    expect(await marker(35)).toBeUndefined();
    expect(await neverScanned(35)).toBe(true);
    expect((await stored(36)).ingestion).toBe('Error');
    expect(await marker(36)).toBeUndefined();
  });

  it('is not sent to the scan again, or marked Error, once its retries are spent', async () => {
    await insertRescan(39, { retryCount: 9 });
    await runCron([39]);
    await pg.query(`INSERT INTO "Post" (id) VALUES (1) ON CONFLICT DO NOTHING`);
    await pg.query(`UPDATE "Image" SET "postId" = 1 WHERE id = 39`);
    const before = await stored(39);
    expect(before.ingestion).toBe('Scanned');

    expect(await queueNeverScannedRescan([39], Prisma.sql`TRUE`)).toEqual({
      queued: [],
      failed: [],
      spent: [39],
    });
    expect(await stored(39)).toEqual(before);
  });
});

describe('the cron recording why it gave up on a row', () => {
  /** Every copy of the reviewed rule, read off the stored row. */
  const reviewedChecks = async (id: number) => {
    const reviewed = imageReviewedSql();
    const { rows } = await pg.query<{
      ingestion: ImageIngestionStatus;
      scanJobs: StoredScanJobs;
      locked: boolean;
      sql: boolean;
      rowPublic: boolean;
    }>(
      `SELECT ingestion, "scanJobs", "nsfwLevelLocked" AS locked, ${reviewed.text} AS sql,
         image_row_public(ingestion, NULL, "blockedFor", FALSE, 1, "nsfwLevelLocked",
           COALESCE(metadata, '{}'), "scanJobs", FALSE, FALSE) AS "rowPublic"
       FROM "Image" i WHERE id = $${reviewed.values.length + 1}`,
      [...reviewed.values, id]
    );
    const { ingestion, scanJobs, locked, sql, rowPublic } = rows[0];
    const ts = isImageReviewed({
      ingestion,
      nsfwLevelLocked: locked,
      nsfwLevelReason: null,
      scanJobs,
    });
    return { scanJobs, checks: { ts, sql, rowPublic } };
  };

  it('keeps a permanent failure on record', async () => {
    await insert(7, { retryCount: 12, permanentFailure: true });

    await runCron([7]);

    const row = await stored(7);
    expect(row.scanJobs.error).toMatchObject({ failureType: 'no-result' });
    expect(row.scanJobs.permanentFailure).toBe(true);
    expect(row.reviewed).toBe(false);
  });

  it('leaves the row reading the same to every reviewed check', async () => {
    await insert(8, { retryCount: 12 });
    const before = await reviewedChecks(8);

    await runCron([8]);

    const after = await reviewedChecks(8);
    expect(after.scanJobs.error).toMatchObject({ failureType: 'no-result' });
    expect(before.checks).toEqual({ ts: true, sql: true, rowPublic: true });
    expect(after.checks).toEqual(before.checks);
  });

  it('control: the same record with a permanent class reads differently to every check', async () => {
    await insert(9, { retryCount: 12 });
    await runCron([9]);
    await pg.query(
      `UPDATE "Image" SET "scanJobs" = jsonb_set("scanJobs", '{error,failureClass}', '"permanent"')
       WHERE id = 9`
    );

    expect((await reviewedChecks(9)).checks).toEqual({ ts: false, sql: false, rowPublic: false });
  });
});

describe('control: a history of transient failures only', () => {
  it('stays reviewable through the same writes', async () => {
    await insert(6, { retryCount: 1, error: transient });
    submitSucceeds();
    await submit(6);
    await callbackFails(6);
    submitFails(500);
    await submit(6);

    const row = await stored(6);
    expect(row.ingestion).toBe('Error');
    expect(row.scanJobs.permanentFailure).toBeUndefined();
    expect(row.reviewed).toBe(true);
  });
});

describe('a video with no measurable duration after repeated scans (#11148)', () => {
  it.each([true, false])('ends hidden from non-owners (nsfwLevelLocked: %s)', async (locked) => {
    await pg.query(
      `INSERT INTO "Image" (id, url, type, width, height, "createdAt", ingestion, "scanJobs", "nsfwLevelLocked")
       VALUES (7, $1, 'video', 100, 100, $2, 'Pending', $3, $4)`,
      [url(7), ago(HOUR), { retryCount: 3 }, locked]
    );
    dbMock.dbWrite.image.findUnique.mockImplementation(
      (async () =>
        (await pg.query(`SELECT metadata, "scanJobs" FROM "Image" WHERE id = 7`)).rows[0]) as never
    );
    mockCreateImageIngestionRequest.mockImplementation(createImageIngestionRequest);
    // The orchestrator's probe reads the video but reports no duration; a submit that got past the
    // stop would succeed, so only the stop can leave the row in Error.
    vi.mocked(invokeVideoMetadataStepTemplate).mockResolvedValue({
      data: { width: 640, height: 360, duration: undefined },
    } as never);
    vi.mocked(submitWorkflow).mockClear();
    vi.mocked(createCivitaiClient).mockReturnValue({
      interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    } as never);
    vi.mocked(submitWorkflow).mockResolvedValue({
      data: { id: 'wf-1' },
      error: null,
      response: new Response(null, { status: 200 }),
    } as never);

    await ingestImage({ image: { id: 7, url: url(7), type: 'video', width: 100, height: 100 } });

    expect(invokeVideoMetadataStepTemplate).toHaveBeenCalled();
    expect(vi.mocked(submitWorkflow).mock.calls).toHaveLength(0);
    const row = await stored(7);
    expect(row.ingestion).toBe('Error');
    expect(row.reviewed).toBe(false);
  });
});

type StoredError = { reason?: string; failureClass?: string };
const storedError = async (id: number) =>
  ((await stored(id)).scanJobs as { error?: StoredError }).error;

describe('a still whose recorded dimensions and size are very large', () => {
  // Width, height and metadata.size can come from the uploader, so they must not decide that a
  // still skips the scanner: it is submitted, and only the scanner's own failure is recorded.
  it('is still submitted to the scanner', async () => {
    await insert(20, { retryCount: 0 }, { ingestion: 'Pending' });
    await pg.query(`UPDATE "Image" SET metadata = '{"size": 200000000}' WHERE id = 20`);
    submitSucceeds();

    const result = await ingestImage({
      image: { id: 20, url: url(20), type: 'image', width: 19437, height: 9226 },
    });

    expect(result).toBe(true);
    expect(mockCreateImageIngestionRequest).toHaveBeenCalledTimes(1);
  });
});

describe('a failed scan the orchestrator gave no reason for', () => {
  it('records that it gave none, with the failed steps, and keeps the retry class', async () => {
    await insert(23, { retryCount: 0 }, { ingestion: 'Pending' });

    await markImageScanError({
      workflowId: 'wf-silent',
      imageId: 23,
      status: 'failed',
      failureType: 'workflow-failed',
      failedSteps: ['scan'],
      reason: null,
    });

    const error = await storedError(23);
    expect(error?.reason).toBe('no reason from orchestrator (failed steps: scan)');
    expect(error?.failureClass).toBe('unknown');
    // The cron re-classifies a stored unknown from its reason text; the fallback must not move it.
    expect(effectiveScanFailureClass(error?.failureClass, error?.reason)).toBe('unknown');
  });
});
