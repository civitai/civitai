import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Orchestrator from '~/server/services/orchestrator/orchestrator.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import {
  IMAGE_RESCAN_RETRY_LIMIT,
  IMAGE_SCAN_TRANSIENT_RETRY_LIMIT,
} from '~/server/services/image-scan-failure';

// A re-sent row whose scan never calls back must still spend its retry ceiling, and a rescan whose
// scan is still running must not be sent again, run through the real submit writer and the real
// ingest cron (its queue pull included) in SQL.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const { mockCreateImageIngestionRequest } = vi.hoisted(() => ({
  mockCreateImageIngestionRequest: vi.fn(),
}));
vi.mock('~/server/services/orchestrator/orchestrator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Orchestrator>()),
  createImageIngestionRequest: mockCreateImageIngestionRequest,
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
const PULL = 100;
setEnv({
  IMAGE_SCANNING_MAX_PER_RUN: PULL,
  // Under the pacer's burst, so a run sends at once.
  IMAGE_SCANNING_RETRY_MAX_PER_RUN: 10,
  IMAGE_SCANNING_RETRY_DELAY: 5,
  IMAGE_SCANNING_PENDING_TIMEOUT: 60 * 24 * 365,
});

const { ingestImage } = await import('~/server/services/image.service');
const { ingestImages } = await import('~/server/jobs/image-ingestion');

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
      "nsfwLevelLocked" boolean NOT NULL DEFAULT TRUE, metadata jsonb,
      "blockedFor" text, "nsfwLevel" int NOT NULL DEFAULT 1, "scannedAt" timestamp(3)
    );
    CREATE TABLE "ImageConnection" ("imageId" int, "entityType" text, "entityId" int);
    CREATE TABLE "Article" (id int PRIMARY KEY, status "ArticleStatus");
    CREATE TABLE "JobQueue" (
      type "JobQueueType", "entityType" "EntityType", "entityId" int,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(), data jsonb
    );
  `);
  const raw = pgliteRaw(pg);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbRead.$queryRaw.mockImplementation(raw.queryRaw as never);
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Image", "JobQueue"`);
  mockCreateImageIngestionRequest.mockReset();
  mockCreateImageIngestionRequest.mockResolvedValue({
    data: { id: 'wf-resubmit' },
    error: undefined,
    status: 200,
    useImageScanning: false,
  });
  // The pull as it was before the hold (oldest first, parked rows left out), so these tests
  // can be run against the code without the fix and fail there.
  dbMock.dbRead.jobQueue.findMany.mockImplementation(
    (async ({ take }: { take: number }) =>
      (
        await pg.query(
          `SELECT "entityId" FROM "JobQueue" WHERE data IS NULL ORDER BY "createdAt" LIMIT $1`,
          [take]
        )
      ).rows) as never
  );
});

const url = (id: number) => `aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeee${id}/a.png`;
const transient = { failureType: 'job-failed', failureClass: 'transient', reason: 'timeout' };

const insert = async (
  id: number,
  ingestion: string,
  scanJobs: object,
  { requestedAgo = (2 * HOUR) as number | null } = {}
) => {
  await pg.query(
    `INSERT INTO "Image" (id, url, width, height, "createdAt", "scanRequestedAt", ingestion, "scanJobs")
     VALUES ($1, $2, 100, 100, $3, $4, $5, $6)`,
    [
      id,
      url(id),
      ago(48 * HOUR),
      requestedAgo === null ? null : ago(requestedAgo),
      ingestion,
      scanJobs,
    ]
  );
  await pg.query(
    `INSERT INTO "JobQueue" (type, "entityType", "entityId") VALUES ('ImageScan', 'Image', $1)`,
    [id]
  );
};

const retryCount = async (id: number) =>
  (
    await pg.query<{ n: number | null }>(
      `SELECT ("scanJobs"->>'retryCount')::int AS n FROM "Image" WHERE id = $1`,
      [id]
    )
  ).rows[0].n;

const queued = async (id: number) =>
  (await pg.query(`SELECT 1 FROM "JobQueue" WHERE "entityId" = $1`, [id])).rows.length > 0;

const runCron = () => ingestImages.run({} as never).result;

/** One hourly cron run in which the last scan never called back. */
const runCronAnHourLater = async (id: number) => {
  await pg.query(`UPDATE "Image" SET "scanRequestedAt" = $1 WHERE id = $2`, [ago(2 * HOUR), id]);
  await runCron();
};

const submit = (id: number) =>
  ingestImage({ image: { id, url: url(id), type: 'image', width: 100, height: 100 } });

describe('an Error row re-sent after a scan that never called back', () => {
  it('stops being re-sent once its re-sends reach the transient ceiling', async () => {
    const start = IMAGE_SCAN_TRANSIENT_RETRY_LIMIT - 2;
    await insert(1, 'Error', { retryCount: start, workflowId: 'wf-lost', lastFailure: transient });

    for (let run = 0; run < 6; run++) await runCronAnHourLater(1);

    expect(mockCreateImageIngestionRequest).toHaveBeenCalledTimes(2);
    expect(await retryCount(1)).toBe(IMAGE_SCAN_TRANSIENT_RETRY_LIMIT);
    expect(await queued(1)).toBe(false);
    // Its own failure stays the one on record.
    const { rows } = await pg.query<{ scanJobs: Record<string, unknown> }>(
      `SELECT "scanJobs" FROM "Image" WHERE id = 1`
    );
    expect(rows[0].scanJobs.lastFailure).toEqual(transient);
    expect(rows[0].scanJobs.error).toBeUndefined();
  });

  it('counts a re-send of an Error row with no scanJobs at all', async () => {
    await insert(2, 'Error', {});
    await pg.query(`UPDATE "Image" SET "scanJobs" = NULL WHERE id = 2`);

    await submit(2);

    expect(await retryCount(2)).toBe(1);
  });
});

describe('control: re-sends that do not count', () => {
  it('a recorded failure is not counted a second time by the re-send that follows it', async () => {
    await insert(3, 'Error', { retryCount: 3, error: transient });

    await submit(3);

    expect(await retryCount(3)).toBe(3);
  });

  it('a Pending re-send keeps its retryCount', async () => {
    await insert(4, 'Pending', { retryCount: 2, workflowId: 'wf-lost', lastFailure: transient });

    await submit(4);

    expect(await retryCount(4)).toBe(2);
  });

  it('a Rescan re-send keeps its retryCount', async () => {
    await insert(5, 'Rescan', { retryCount: 2, workflowId: 'wf-lost', lastFailure: transient });

    await submit(5);

    expect(await retryCount(5)).toBe(2);
  });
});

const submitFails = (status: number) =>
  mockCreateImageIngestionRequest.mockResolvedValueOnce({
    data: undefined,
    error: { title: 'Server Error', status },
    status,
    useImageScanning: false,
  });

describe('an Error row whose lost scan is followed by a failed submit', () => {
  it('stops being re-sent when lost scans alternate with 429 submits', async () => {
    const start = IMAGE_SCAN_TRANSIENT_RETRY_LIMIT - 2;
    await insert(6, 'Error', { retryCount: start, workflowId: 'wf-lost', lastFailure: transient });

    for (let run = 0; run < 8; run++) {
      if (run % 2 === 0) submitFails(429);
      await runCronAnHourLater(6);
    }

    expect(mockCreateImageIngestionRequest).toHaveBeenCalledTimes(3);
    expect(await retryCount(6)).toBe(IMAGE_SCAN_TRANSIENT_RETRY_LIMIT);
    expect(await queued(6)).toBe(false);
  });

  it('counts both the lost scan and a failed submit', async () => {
    await insert(7, 'Error', { retryCount: 5, workflowId: 'wf-lost', lastFailure: transient });
    submitFails(500);

    await submit(7);

    expect(await retryCount(7)).toBe(7);
  });
});

describe('control: failed submits that count as before', () => {
  it('a 429 after a recorded failure spends nothing', async () => {
    await insert(8, 'Error', { retryCount: 5, error: transient });
    submitFails(429);

    await submit(8);

    expect(await retryCount(8)).toBe(5);
  });

  it('a failed Pending submit counts once', async () => {
    await insert(9, 'Pending', { retryCount: 1, workflowId: 'wf-lost', lastFailure: transient });
    submitFails(500);

    await submit(9);

    expect(await retryCount(9)).toBe(2);
  });
});

const sentIds = () =>
  mockCreateImageIngestionRequest.mock.calls.map(
    ([input]) => (input as { imageId: number }).imageId
  );
const scanJobs = async (id: number) =>
  (
    await pg.query<{ scanJobs: Record<string, unknown> }>(
      `SELECT "scanJobs" FROM "Image" WHERE id = $1`,
      [id]
    )
  ).rows[0].scanJobs;
const ingestion = async (id: number) =>
  (await pg.query<{ ingestion: string }>(`SELECT ingestion FROM "Image" WHERE id = $1`, [id]))
    .rows[0].ingestion;
/** A Rescan row whose scan was sent and has not come back. */
const inFlight = { workflowId: 'wf-running', rescanSent: true };

describe('a rescan whose scan is still running', () => {
  it('is not sent again within 12 hours, and stays queued', async () => {
    await insert(20, 'Rescan', inFlight);

    await runCron();

    expect(sentIds()).toEqual([]);
    expect(await queued(20)).toBe(true);
  });

  it('does not keep other rows out of the pull when there are more of them than it takes', async () => {
    await pg.query(
      `INSERT INTO "Image" (id, url, width, height, "createdAt", "scanRequestedAt", ingestion, "scanJobs")
       SELECT g, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/' || g || '.png', 100, 100, $1, $2, 'Rescan', $3
       FROM generate_series(1000, 1000 + $4 - 1) g`,
      [ago(48 * HOUR), ago(2 * HOUR), inFlight, PULL]
    );
    await pg.query(
      `INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt")
       SELECT 'ImageScan', 'Image', g, $1 FROM generate_series(1000, 1000 + $2 - 1) g`,
      [ago(24 * HOUR), PULL]
    );
    await insert(21, 'Rescan', {}, { requestedAgo: null });
    await insert(22, 'Error', { retryCount: 1, error: transient });
    await insert(23, 'Pending', { workflowId: 'wf-lost' });

    await runCron();

    expect(sentIds().sort()).toEqual([21, 22, 23]);
  });

  it('is sent again after 12 hours with no result, and counts the lost attempt', async () => {
    await insert(24, 'Rescan', { ...inFlight, retryCount: 3 }, { requestedAgo: 13 * HOUR });

    await runCron();

    expect(sentIds()).toEqual([24]);
    expect(await scanJobs(24)).toMatchObject({ retryCount: 4, rescanSent: true });
  });

  it('goes to Error once its lost attempts reach the rescan retry limit', async () => {
    await insert(
      25,
      'Rescan',
      { ...inFlight, retryCount: IMAGE_RESCAN_RETRY_LIMIT - 1 },
      { requestedAgo: 13 * HOUR }
    );

    await runCron();
    await pg.query(`UPDATE "Image" SET "scanRequestedAt" = $1 WHERE id = 25`, [ago(13 * HOUR)]);
    await runCron();

    expect(sentIds()).toEqual([25]);
    expect(await ingestion(25)).toBe('Error');
  });
});

describe('the queue pull', () => {
  // A withheld image's refused scan parks its row with `data`; it must not take a slot in the pull.
  it('leaves parked rows out', async () => {
    await insert(26, 'Pending', { workflowId: 'wf-lost' });
    await pg.query(`UPDATE "JobQueue" SET data = '{"parked": true}' WHERE "entityId" = 26`);

    await runCron();

    expect(sentIds()).toEqual([]);
    expect(await queued(26)).toBe(true);
  });

  it('takes the oldest rows first, and no more than it is allowed', async () => {
    // The oldest row is inserted last, so a pull in table order would leave it out.
    await pg.query(
      `INSERT INTO "Image" (id, url, width, height, "createdAt", "scanRequestedAt", ingestion, "scanJobs")
       SELECT g, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/' || g || '.png', 100, 100, $1, $2, 'Error', $3
       FROM generate_series(2000, 2000 + $4) g`,
      [ago(48 * HOUR), ago(2 * HOUR), { retryCount: 1, error: transient }, PULL]
    );
    await pg.query(
      `INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt")
       SELECT 'ImageScan', 'Image', g, now() - interval '1 hour' + (g - 2000) * interval '1 second'
       FROM generate_series(2001, 2000 + $1) g`,
      [PULL]
    );
    await pg.query(
      `INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt")
       VALUES ('ImageScan', 'Image', 2000, now() - interval '24 hours')`
    );

    const result = await runCron();

    expect(result).toMatchObject({ sendable: PULL });
    expect(sentIds()[0]).toBe(2000);
  });
});

describe('control: a rescan with no scan in flight follows the retry delay', () => {
  it('a rescan requested after a verdict', async () => {
    await insert(30, 'Rescan', { workflowId: 'wf-done' }, { requestedAgo: HOUR });

    await runCron();

    expect(sentIds()).toEqual([30]);
  });

  it('a Pending re-send is not held', async () => {
    await insert(31, 'Pending', { workflowId: 'wf-lost' });
    await submit(31);
    await pg.query(`UPDATE "Image" SET "scanRequestedAt" = $1 WHERE id = 31`, [ago(10 * 60_000)]);

    await runCron();

    expect(sentIds()).toEqual([31, 31]);
  });

  it.each([500, 429])('a rescan whose re-send failed with %s', async (status) => {
    await insert(32, 'Rescan', inFlight);
    submitFails(status);
    await submit(32);
    await pg.query(`UPDATE "Image" SET "scanRequestedAt" = $1 WHERE id = 32`, [ago(10 * 60_000)]);

    await runCron();

    expect(sentIds()).toEqual([32, 32]);
    expect((await scanJobs(32)).rescanSent).toBe(true);
  });

  it('every rescan when the hold is off, and no attempt is counted', async () => {
    setEnv({ IMAGE_RESCAN_RESEND_HOURS: 0 });
    try {
      await insert(33, 'Rescan', { ...inFlight, retryCount: 3 });

      await runCron();

      expect(sentIds()).toEqual([33]);
      expect(await retryCount(33)).toBe(3);
    } finally {
      setEnv({ IMAGE_RESCAN_RESEND_HOURS: 12 });
    }
  });
});
