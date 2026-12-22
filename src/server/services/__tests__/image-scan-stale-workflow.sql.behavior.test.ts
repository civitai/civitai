import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { signalClient } from '~/utils/signal-client';

// A scan callback from a workflow that is not the image's current one, through the real callback
// services and the real error write in SQL. Such a failure arrives when a scan was sent twice; it
// must not overwrite the row of the scan that is still running or already decided.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

// The owner's signal is the network call a callback makes.
const send = vi.spyOn(signalClient, 'send');

const { processImageScanningWorkflow } = await import(
  '~/server/services/image-scanning-result.service'
);
const { processImageScanWorkflow } = await import('~/server/services/image-scan-result.service');
const { applySongScanResult } = await import('~/server/services/audio-scan/apply-song-scan');
const { markImageScanError } = await import('~/server/services/image-scan-pipeline');

let pg: PGlite;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, type text DEFAULT 'image', "userId" int,
      "scanRequestedAt" timestamp(3), ingestion "ImageIngestionStatus" NOT NULL,
      "scanJobs" jsonb, "blockedFor" text, "nsfwLevel" int NOT NULL DEFAULT 1, metadata jsonb, "scannedAt" timestamp(3)
    );
  `);
  const raw = pgliteRaw(pg);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
});

beforeEach(async () => {
  await pg.exec(`TRUNCATE "Image"`);
  send.mockReset();
  send.mockResolvedValue(undefined);
  dbMock.dbWrite.image.findUnique.mockReset();
  dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue(null);
});

const insert = async (
  id: number,
  ingestion: string,
  scanJobs: object,
  { type = 'image', blockedFor = null as string | null } = {}
) =>
  pg.query(
    `INSERT INTO "Image" (id, type, "userId", "scanRequestedAt", ingestion, "scanJobs", "blockedFor")
     VALUES ($1, $2, 7, $3, $4, $5, $6)`,
    [id, type, ago(60_000), ingestion, scanJobs, blockedFor]
  );

const row = async (id: number) =>
  (
    await pg.query<{ ingestion: string; scanJobs: Record<string, unknown> }>(
      `SELECT ingestion, "scanJobs" FROM "Image" WHERE id = $1`,
      [id]
    )
  ).rows[0];

const current = { workflowId: 'wf-current', retryCount: 2 };

const imageScanFails = (imageId: number, workflowId: string) =>
  processImageScanningWorkflow({ workflowId, imageId, status: 'failed', steps: [] });

/** The image's own workflow came back, but storing its result threw. */
const imageResultNotStored = (imageId: number, workflowId: string) => {
  dbMock.dbWrite.image.findUnique.mockRejectedValue(new Error('connection reset'));
  return processImageScanningWorkflow({
    workflowId,
    imageId,
    status: 'succeeded',
    steps: [
      {
        $type: 'imageScanning',
        output: { nsfwLevel: 'pg', tagging: { ran: true, tags: [] } },
      },
    ],
  });
};

const songScanFails = (imageId: number, workflowId: string) => {
  dbMock.dbWrite.image.findUnique.mockResolvedValue({
    id: imageId,
    type: 'audio',
    userId: 7,
    ingestion: 'Rescan',
    meta: {},
    metadata: {},
  } as never);
  return applySongScanResult({
    imageId,
    workflowId,
    steps: [],
    parsed: { ok: false, error: 'workflow failed', failureType: 'workflow-failed' },
  });
};

const songResultNotStored = (imageId: number, workflowId: string) => {
  dbMock.dbWrite.image.findUnique.mockRejectedValue(new Error('connection reset'));
  return applySongScanResult({
    imageId,
    workflowId,
    steps: [],
    parsed: { ok: false, error: 'workflow failed', failureType: 'workflow-failed' },
  });
};

describe('a failure from a workflow that is not the image’s current one', () => {
  it.each(['Scanned', 'Rescan', 'Pending'])(
    'leaves a %s row as it was and sends no signal',
    async (ingestion) => {
      await insert(1, ingestion, current);
      const before = await row(1);

      await imageScanFails(1, 'wf-old');

      expect(await row(1)).toEqual(before);
      expect(send).not.toHaveBeenCalled();
    }
  );

  it('leaves the row as it was on the older scan service too', async () => {
    await insert(2, 'Scanned', current);
    const before = await row(2);

    await processImageScanWorkflow({
      workflowId: 'wf-old',
      imageId: 2,
      status: 'failed',
      steps: [],
    });

    expect(await row(2)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves a song as it was', async () => {
    await insert(3, 'Scanned', current, { type: 'audio' });
    const before = await row(3);

    await songScanFails(3, 'wf-old');

    expect(await row(3)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves a scanned video as it was when the old workflow extracted no frames', async () => {
    await insert(4, 'Scanned', current);
    const before = await row(4);

    await processImageScanningWorkflow({
      workflowId: 'wf-old',
      imageId: 4,
      status: 'succeeded',
      steps: [{ $type: 'videoFrameExtraction', name: 'frames', output: { frames: [] } }],
    });

    expect(await row(4)).toEqual(before);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('control: failures that are recorded as before', () => {
  it('the current workflow’s failure', async () => {
    await insert(10, 'Pending', current);

    await imageScanFails(10, 'wf-current');

    expect(await row(10)).toMatchObject({
      ingestion: 'Error',
      scanJobs: { workflowId: 'wf-current', retryCount: 3 },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('an early failure of a first upload, whose send has not stored its id yet', async () => {
    await insert(11, 'Pending', {});

    await imageScanFails(11, 'wf-first');

    expect(await row(11)).toMatchObject({
      ingestion: 'Error',
      scanJobs: { workflowId: 'wf-first', retryCount: 1 },
    });
  });

  it('another workflow whose result we failed to store, on a scanned image', async () => {
    await insert(12, 'Scanned', current);

    await imageResultNotStored(12, 'wf-old');

    expect(await row(12)).toMatchObject({
      ingestion: 'Error',
      scanJobs: {
        workflowId: 'wf-old',
        retryCount: 3,
        error: { failureType: 'processing-failed' },
      },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('another workflow whose result we failed to store, on a scanned song', async () => {
    await insert(13, 'Scanned', current, { type: 'audio' });

    await songResultNotStored(13, 'wf-old');

    expect(await row(13)).toMatchObject({
      ingestion: 'Error',
      scanJobs: { workflowId: 'wf-old', error: { failureType: 'processing-failed' } },
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('another workflow that came back incomplete', async () => {
    await insert(14, 'Scanned', current);

    await processImageScanningWorkflow({
      workflowId: 'wf-old',
      imageId: 14,
      status: 'succeeded',
      steps: [],
    });

    expect(await row(14)).toMatchObject({
      ingestion: 'Error',
      scanJobs: {
        workflowId: 'wf-old',
        error: { failureType: 'unusable-result', reason: expect.stringMatching(/^Incomplete/) },
      },
    });
  });
});

describe('a recorded failure ends the rescan in flight', () => {
  it('clears the marker on a blocked image that stays in Rescan', async () => {
    await insert(20, 'Rescan', { ...current, rescanSent: true }, { blockedFor: 'moderated' });

    await markImageScanError({
      workflowId: 'wf-current',
      imageId: 20,
      status: 'failed',
      failureType: 'job-failed',
      failedSteps: [],
    });

    const after = await row(20);
    expect(after.ingestion).toBe('Rescan');
    expect(after.scanJobs.rescanSent).toBeUndefined();
  });
});
