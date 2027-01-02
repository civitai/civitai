import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { resetEnv, setEnv } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

const h = vi.hoisted(() => ({
  submitWorkflow: vi.fn(),
  resolveDownloadUrl: vi.fn(),
  isDefiniteNotFound: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('@civitai/orchestration-client', () => ({ submitWorkflow: h.submitWorkflow }));
vi.mock('~/server/services/orchestrator/client', () => ({ internalOrchestratorClient: {} }));
vi.mock('~/utils/delivery-worker', () => ({
  resolveDownloadUrl: h.resolveDownloadUrl,
  isDefiniteNotFound: h.isDefiniteNotFound,
}));

import {
  extractionFailedTooOften,
  TRAINING_DATA_REFUSED,
  TRAINING_DATA_SCAN_GAVE_UP,
  TrainingDataSourceUnreadable,
  uncountUnconfirmedResubmit,
  healStalledTrainingDataScans,
  trainingDataObjectUnchanged,
  requeueGivenUpTrainingDataScans,
  requeuePendingTrainingDataScans,
  reverifyTrainingDataScans,
  submitTrainingDataScan,
  submitTrainingDataScanSafe,
} from '~/server/services/training-data-scan.service';

const TARGET = { fileId: 56, modelVersionId: 7, url: 'https://bucket/data.zip' };
const ZIP_BYTES = 2048;

const ETAG = '"e1"';
const B2_FILE_ID = '4_z27c88f1d_f1_d20261209_m134020_c004_v0402011_t0004_u01700000000000';
const source = (
  init: { status?: number; length?: string | null; etag?: string | null; b2FileId?: string } = {}
) =>
  new Response(init.status && init.status >= 400 ? null : 'zipbytes', {
    status: init.status ?? 200,
    headers: {
      ...(init.length !== null && { 'content-length': init.length ?? String(ZIP_BYTES) }),
      ...(init.etag !== null && { etag: init.etag ?? ETAG }),
      ...(init.b2FileId && { 'x-bz-file-id': init.b2FileId }),
    },
  });

/** Answers the zip read, then the blob upload. */
function orchestratorAnswers({ upload = { id: 'BLOB1' } as object, uploadStatus = 200 } = {}) {
  h.fetch.mockImplementation(async (input: string) => {
    if (input.endsWith('/v2/consumer/blobs'))
      return new Response(JSON.stringify(upload), { status: uploadStatus });
    return source();
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', h.fetch);
  setEnv({
    ORCHESTRATOR_ENDPOINT: 'https://orch.example/',
    ORCHESTRATOR_ACCESS_TOKEN: 'svc-token',
    NEXTAUTH_URL: 'https://civitai.example',
    WEBHOOK_TOKEN: 'hook',
  });
  h.fetch.mockReset();
  h.submitWorkflow.mockReset().mockResolvedValue({ data: { id: 'wf-1' } });
  h.resolveDownloadUrl.mockReset().mockResolvedValue({ url: 'https://signed/data.zip' });
  h.isDefiniteNotFound.mockReset().mockReturnValue(false);
  dbMock.dbWrite.modelFile.update.mockReset().mockResolvedValue({});
  orchestratorAnswers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetEnv();
});

describe('submitTrainingDataScan', () => {
  it('copies the zip to the orchestrator and runs a virus scan on the blob', async () => {
    await submitTrainingDataScan(TARGET);

    // Stamped first, so a submit that fails is still one the self-heal can find.
    expect(dbMock.dbWrite.modelFile.update).toHaveBeenCalledWith({
      where: { id: 56 },
      data: { scanRequestedAt: expect.any(Date) },
      select: { id: true },
    });
    expect(dbMock.dbWrite.modelFile.update.mock.invocationCallOrder[0]).toBeLessThan(
      h.fetch.mock.invocationCallOrder[0]
    );

    expect(h.resolveDownloadUrl).toHaveBeenCalledWith(56, TARGET.url, undefined, {
      caller: 'training-data',
      actor: 'internal',
    });
    const [uploadUrl, upload] = h.fetch.mock.calls[1];
    expect(uploadUrl).toBe('https://orch.example/v2/consumer/blobs');
    expect(upload.headers).toMatchObject({
      Authorization: 'Bearer svc-token',
      'Content-Length': String(ZIP_BYTES),
    });

    const { body } = h.submitWorkflow.mock.calls[0][0];
    const metadata = {
      fileId: 56,
      modelVersionId: 7,
      url: TARGET.url,
      etag: ETAG,
      size: ZIP_BYTES,
      scan: 'training-data-blob',
    };
    expect(body.metadata).toEqual(metadata);
    expect(body.steps).toEqual([
      {
        $type: 'modelClamScan',
        name: 'clamScan',
        metadata,
        input: { model: 'urn:air:other:other:orchestrator:blob@BLOB1' },
      },
      {
        $type: 'modelPickleScan',
        name: 'pickleScan',
        metadata,
        input: { model: 'urn:air:other:other:orchestrator:blob@BLOB1' },
      },
      // The webhook checks the scan against the zip's entries, and rates an uploaded zip from them.
      {
        $type: 'archiveExtraction',
        name: 'extract',
        input: { sourceUrl: 'urn:air:other:other:orchestrator:blob@BLOB1', maxEntries: 2000 },
      },
    ]);
    expect(body.callbacks).toEqual([
      expect.objectContaining({
        url: 'https://civitai.example/api/webhooks/model-file-scan-result?token=hook',
      }),
    ]);
  });

  it('scans a B2 zip, which has no ETag, by its B2 file id', async () => {
    h.fetch.mockImplementation(async (input: string) =>
      input.endsWith('/v2/consumer/blobs')
        ? new Response(JSON.stringify({ id: 'BLOB1' }))
        : source({ etag: null, b2FileId: B2_FILE_ID })
    );

    expect(await submitTrainingDataScan(TARGET)).toBe(true);

    const { metadata } = h.submitWorkflow.mock.calls[0][0].body;
    expect(metadata).toMatchObject({ b2FileId: B2_FILE_ID, size: ZIP_BYTES });
    expect(metadata).not.toHaveProperty('etag');
  });

  it('refuses a zip with neither an ETag nor a B2 file id, and copies nothing', async () => {
    h.fetch.mockImplementation(async () => source({ etag: null }));

    await expect(submitTrainingDataScan(TARGET)).rejects.toBeInstanceOf(
      TrainingDataSourceUnreadable
    );
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.submitWorkflow).not.toHaveBeenCalled();
  });

  it('leaves a zip too large to copy in time Pending, and copies nothing', async () => {
    h.fetch.mockImplementation(async () => source({ length: String(5 * 1024 ** 3) }));

    expect(await submitTrainingDataScan(TARGET)).toBe(false);

    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(h.submitWorkflow).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'training-data-scan-too-large',
        fileId: 56,
        payload: { size: 5 * 1024 ** 3 },
      })
    );
  });

  it("doesn't rate a Studio dataset's zip, whose rating the archive writes", async () => {
    dbMock.dbWrite.modelFile.update.mockResolvedValue({
      metadata: { datasetArchive: { status: 'archived' }, nsfwLevel: 4, fullyRated: true },
    });
    await submitTrainingDataScan(TARGET);
    const { body } = h.submitWorkflow.mock.calls[0][0];
    // Extracted all the same, for the check against its entries: the rating write refuses the row.
    expect(body.steps.map((s: { $type: string }) => s.$type)).toEqual([
      'modelClamScan',
      'modelPickleScan',
      'archiveExtraction',
    ]);
  });

  it.each([
    ['the zip read fails', () => h.fetch.mockResolvedValueOnce(source({ status: 404 }))],
    ['the zip has no length', () => h.fetch.mockResolvedValueOnce(source({ length: null }))],
    ['the zip is empty', () => h.fetch.mockResolvedValueOnce(source({ length: '0' }))],
    ['the zip has no ETag', () => h.fetch.mockResolvedValueOnce(source({ etag: null }))],
    ['the upload is refused', () => orchestratorAnswers({ uploadStatus: 500 })],
    ['the upload names no blob', () => orchestratorAnswers({ upload: {} })],
  ])('throws, and submits no scan of nothing, when %s', async (_, fail) => {
    fail();

    await expect(submitTrainingDataScan(TARGET)).rejects.toThrow();
    expect(h.submitWorkflow).not.toHaveBeenCalled();
  });

  it('throws when the scan workflow is not accepted', async () => {
    h.submitWorkflow.mockResolvedValue({ data: undefined });

    await expect(submitTrainingDataScan(TARGET)).rejects.toThrow('not accepted for file 56');
  });

  it('releases the zip read when the copy cannot go ahead', async () => {
    const cancel = vi.fn(async () => undefined);
    h.fetch.mockResolvedValueOnce({
      ok: false,
      status: 503,
      headers: new Headers(),
      body: { cancel },
    });

    await expect(submitTrainingDataScan(TARGET)).rejects.toThrow('unreadable: 503');
    expect(cancel).toHaveBeenCalled();
  });

  it('gives a source lookup 30 seconds, then fails as transient', async () => {
    vi.useFakeTimers();
    try {
      h.resolveDownloadUrl.mockReturnValue(new Promise(() => undefined));
      const submit = submitTrainingDataScan(TARGET).catch((error: Error) => error);

      let settled = false;
      void submit.then(() => (settled = true));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);

      const error = await submit;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(TrainingDataSourceUnreadable);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'no object at the url',
      () => {
        h.resolveDownloadUrl.mockRejectedValue(new Error('404'));
        h.isDefiniteNotFound.mockReturnValue(true);
      },
    ],
    ['no length', () => h.fetch.mockResolvedValueOnce(source({ length: null }))],
    ['no ETag', () => h.fetch.mockResolvedValueOnce(source({ etag: null }))],
    ['a read answering 404', () => h.fetch.mockResolvedValueOnce(source({ status: 404 }))],
    ['a read answering 410', () => h.fetch.mockResolvedValueOnce(source({ status: 410 }))],
  ])('calls a source with %s unreadable', async (_, arrange) => {
    arrange();
    await expect(submitTrainingDataScan(TARGET)).rejects.toBeInstanceOf(
      TrainingDataSourceUnreadable
    );
  });

  it.each([
    [
      'a lookup that is not a definite absence',
      () => h.resolveDownloadUrl.mockRejectedValue(new Error('503')),
    ],
    ['a refused read', () => h.fetch.mockResolvedValueOnce(source({ status: 503 }))],
  ])('calls %s transient', async (_, arrange) => {
    arrange();
    const error = await submitTrainingDataScan(TARGET).catch((e: Error) => e);
    expect(error).not.toBeInstanceOf(TrainingDataSourceUnreadable);
  });

  it('submits nothing, and writes no verdict, without an orchestrator token outside production', async () => {
    setEnv({ ORCHESTRATOR_ACCESS_TOKEN: undefined });

    // Not a submit: the self-heal counts none toward giving up.
    expect(await submitTrainingDataScanSafe(TARGET, 'test')).toBe(false);

    expect(h.fetch).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.update).not.toHaveBeenCalled();
  });
});

describe('trainingDataObjectUnchanged', () => {
  const SCANNED = { fileId: 56, url: TARGET.url, etag: ETAG, size: ZIP_BYTES };
  const answer = (status: number, headers: Record<string, string>) =>
    h.fetch.mockResolvedValue(new Response(status === 206 ? 'z' : null, { status, headers }));

  it('confirms the same ETag and length, reading one byte', async () => {
    answer(206, { etag: ETAG, 'content-range': `bytes 0-0/${ZIP_BYTES}` });

    expect(await trainingDataObjectUnchanged(SCANNED)).toBe(true);
    const [url, init] = h.fetch.mock.calls[0];
    expect(url).toBe('https://signed/data.zip');
    expect(init.headers).toEqual({ Range: 'bytes=0-0' });
  });

  it('confirms a full answer by its length', async () => {
    answer(200, { etag: ETAG, 'content-length': String(ZIP_BYTES) });
    expect(await trainingDataObjectUnchanged(SCANNED)).toBe(true);
  });

  it.each([
    [
      'another ETag',
      () => answer(206, { etag: '"e2"', 'content-range': `bytes 0-0/${ZIP_BYTES}` }),
    ],
    ['another length', () => answer(206, { etag: ETAG, 'content-range': 'bytes 0-0/4096' })],
    ['no length', () => answer(206, { etag: ETAG })],
    ['a refused read', () => answer(403, { etag: ETAG })],
    ['a failed request', () => h.fetch.mockRejectedValue(new Error('timeout'))],
    ['a failed url lookup', () => h.resolveDownloadUrl.mockRejectedValue(new Error('down'))],
  ])('does not confirm %s', async (_, arrange) => {
    arrange();
    expect(await trainingDataObjectUnchanged(SCANNED)).toBe(false);
  });

  it.each([
    ['no ETag', { ...SCANNED, etag: undefined }],
    ['no length', { ...SCANNED, size: undefined }],
  ])('does not confirm a scan that recorded %s, without asking', async (_, scanned) => {
    expect(await trainingDataObjectUnchanged(scanned)).toBe(false);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  describe('a B2 zip, which has no ETag', () => {
    const B2_SCANNED = { fileId: 56, url: TARGET.url, b2FileId: B2_FILE_ID, size: ZIP_BYTES };

    it('confirms the same B2 file id and length', async () => {
      answer(206, { 'x-bz-file-id': B2_FILE_ID, 'content-range': `bytes 0-0/${ZIP_BYTES}` });
      expect(await trainingDataObjectUnchanged(B2_SCANNED)).toBe(true);
    });

    it.each([
      [
        'another B2 file id (a re-upload, or a stale cached copy)',
        { 'x-bz-file-id': '4_zOTHER', 'content-range': `bytes 0-0/${ZIP_BYTES}` },
      ],
      ['another length', { 'x-bz-file-id': B2_FILE_ID, 'content-range': 'bytes 0-0/4096' }],
      ['no file id', { 'content-range': `bytes 0-0/${ZIP_BYTES}` }],
      ['an ETag in its place', { etag: B2_FILE_ID, 'content-range': `bytes 0-0/${ZIP_BYTES}` }],
    ])('does not confirm %s', async (_, headers) => {
      answer(206, headers);
      expect(await trainingDataObjectUnchanged(B2_SCANNED)).toBe(false);
    });
  });
});

describe('submitTrainingDataScanSafe', () => {
  it('logs a failed submit and says so instead of throwing', async () => {
    h.submitWorkflow.mockRejectedValue(new Error('orchestrator down'));

    expect(await submitTrainingDataScanSafe(TARGET, 'test')).toBe(false);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'training-data-scan-submit', op: 'test', fileId: 56 })
    );
  });
});

describe('requeuePendingTrainingDataScans', () => {
  const rows = [
    { id: 1, url: 'https://bucket/1.zip', modelVersionId: 10 },
    { id: 2, url: 'https://bucket/2.zip', modelVersionId: 20 },
  ];

  beforeEach(() => {
    dbMock.dbWrite.modelFile.count.mockReset().mockResolvedValue(1389);
    dbMock.dbWrite.modelFile.findMany.mockReset().mockResolvedValue(rows);
  });

  it('only counts on a dry run', async () => {
    const result = await requeuePendingTrainingDataScans({ limit: 2, dryRun: true });

    expect(result).toEqual({ dryRun: true, total: 1389, page: 2, nextAfterId: 2 });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.submitWorkflow).not.toHaveBeenCalled();
  });

  it('selects only Pending Training Data zips that have bytes, after the cursor', async () => {
    await requeuePendingTrainingDataScans({ limit: 2, afterId: 0, dryRun: true });

    const { where, orderBy } = dbMock.dbWrite.modelFile.findMany.mock.calls[0][0];
    expect(where).toMatchObject({
      type: 'Training Data',
      virusScanResult: 'Pending',
      sizeKB: { gt: 0 },
      OR: [{ exists: null }, { exists: true }],
      id: { gt: 0 },
    });
    // Not one submitted within the hour, which may still be copying or scanning.
    const [{ OR: notInFlight }] = where.AND;
    expect(notInFlight[0]).toEqual({ scanRequestedAt: null });
    expect(Date.now() - notInFlight[1].scanRequestedAt.lt.getTime()).toBeGreaterThanOrEqual(
      60 * 60_000
    );
    expect(orderBy).toEqual({ id: 'asc' });
  });

  it('submits each zip of the page it claimed and reports the ones that failed', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    h.submitWorkflow.mockImplementation(
      async ({ body }: { body: { metadata: { fileId: number } } }) =>
        body.metadata.fileId === 2 ? { data: undefined } : { data: { id: 'wf-1' } }
    );

    const result = await requeuePendingTrainingDataScans({ limit: 50, dryRun: false });

    expect(h.submitWorkflow).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ submitted: 1, failed: [2], nextAfterId: null });
  });

  it('says why each zip failed: unreadable, too large to copy, or an error', async () => {
    dbMock.dbWrite.modelFile.findMany.mockResolvedValue([
      ...rows,
      { id: 3, url: 'https://bucket/3.zip', modelVersionId: 30 },
    ]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    h.resolveDownloadUrl.mockImplementation(async (fileId: number) => ({
      url: `https://signed/${fileId}.zip`,
    }));
    h.fetch.mockImplementation(async (input: string) => {
      if (input.endsWith('/1.zip')) return source({ status: 404 });
      if (input.endsWith('/2.zip')) return source({ length: String(5 * 1024 ** 3) });
      return source({ status: 503 });
    });

    const result = await requeuePendingTrainingDataScans({ limit: 50, dryRun: false });

    expect(h.submitWorkflow).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      submitted: 0,
      failedBy: { unreadable: [1], skipped: [2], error: [3] },
    });
    expect([...(result.failed ?? [])].sort()).toEqual([1, 2, 3]);
  });

  it('gives up at once on an unreadable zip, and leaves one too large or erroring Pending', async () => {
    dbMock.dbWrite.modelFile.findMany.mockResolvedValue([
      ...rows,
      { id: 3, url: 'https://bucket/3.zip', modelVersionId: 30 },
    ]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }, { id: 3 }]);
    dbMock.dbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 1 });
    h.resolveDownloadUrl.mockImplementation(async (fileId: number) => ({
      url: `https://signed/${fileId}.zip`,
    }));
    h.fetch.mockImplementation(async (input: string) => {
      if (input.endsWith('/1.zip')) return source({ status: 404 });
      if (input.endsWith('/2.zip')) return source({ length: String(5 * 1024 ** 3) });
      return source({ status: 503 });
    });

    const result = await requeuePendingTrainingDataScans({ limit: 50, dryRun: false });

    expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledWith({
      where: { id: 1, url: rows[0].url, type: 'Training Data', virusScanResult: 'Pending' },
      data: expect.objectContaining({
        virusScanResult: 'Error',
        virusScanMessage: TRAINING_DATA_SCAN_GAVE_UP,
      }),
    });
    expect(result).toMatchObject({ failedBy: { unreadable: [1], skipped: [2], error: [3] } });
  });

  it('still returns the page and its cursor when a give-up write fails', async () => {
    dbMock.dbWrite.modelFile.findMany.mockResolvedValue(rows);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    dbMock.dbWrite.modelFile.updateMany.mockReset().mockRejectedValue(new Error('db down'));
    h.resolveDownloadUrl.mockImplementation(async (fileId: number) => ({
      url: `https://signed/${fileId}.zip`,
    }));
    h.fetch.mockImplementation(async (input: string) =>
      input.endsWith('/1.zip') ? source({ status: 404 }) : source({ status: 503 })
    );

    const result = await requeuePendingTrainingDataScans({ limit: 2, dryRun: false });

    expect(result).toMatchObject({
      page: 2,
      nextAfterId: 2,
      failedBy: { unreadable: [1], skipped: [], error: [2] },
    });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'training-data-scan-requeue-give-up-failed', fileId: 1 })
    );
  });

  it('skips a zip another request claimed first', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 2 }]);

    const result = await requeuePendingTrainingDataScans({ limit: 50, dryRun: false });

    expect(h.submitWorkflow).toHaveBeenCalledTimes(1);
    expect(h.submitWorkflow.mock.calls[0][0].body.metadata.fileId).toBe(2);
    expect(result).toMatchObject({ page: 1, submitted: 1 });
    const [sql, ids, staleSeconds, neverSubmitted] = dbMock.dbWrite.$queryRaw.mock.calls[0];
    expect(ids).toEqual([1, 2]);
    // A claim older than the in-flight window is taken again, and so is a row never submitted.
    expect(sql.join('?')).toMatch(
      /AND "type" = 'Training Data'\s+AND \("scanRequestedAt" < now\(\) - \? \* interval '1 second'\s+OR \(\?::boolean AND "scanRequestedAt" IS NULL\)/
    );
    expect(staleSeconds).toBe(60 * 60);
    expect(neverSubmitted).toBe(true);
  });

  it('claims the page before it submits any of it', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([{ id: 1 }, { id: 2 }]);

    await requeuePendingTrainingDataScans({ limit: 50, dryRun: false });

    expect(dbMock.dbWrite.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      h.submitWorkflow.mock.invocationCallOrder[0]
    );
  });
});

describe('healStalledTrainingDataScans', () => {
  const stalled = { id: 3, url: 'https://bucket/3.zip', modelVersionId: 30 };
  let healSetCalls: Array<[string, unknown]> = [];

  beforeEach(() => {
    dbMock.dbWrite.modelFile.findMany.mockReset().mockResolvedValue([stalled]);
    dbMock.dbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 1 });
    dbMock.dbWrite.$queryRaw.mockReset().mockResolvedValue([{ id: 3 }]);
    redisMock.redis.get.mockReset().mockResolvedValue(null);
    redisMock.redis.incrBy.mockReset().mockResolvedValue(1);
    healSetCalls = [];
    // A resubmit is counted by SET NX EX + INCR in one MULTI; the INCR lands on the same
    // `redis.incrBy` counter the tests read, so every count stays in one place.
    redisMock.redis.multi.mockReset().mockImplementation(() => {
      const queued: Array<() => unknown> = [];
      const chain = {
        set: vi.fn((key: string, _value: string, opts: unknown) => {
          healSetCalls.push([key, opts]);
          queued.push(() => 'OK');
          return chain;
        }),
        incr: vi.fn((key: string) => {
          queued.push(() => redisMock.redis.incrBy(key, 1));
          return chain;
        }),
        exec: vi.fn(async () => Promise.all(queued.map((op) => op()))),
      };
      return chain;
    });
  });

  it('never picks a zip that was never submitted, nor one on a removed model', async () => {
    await healStalledTrainingDataScans();

    const { where, take } = dbMock.dbWrite.modelFile.findMany.mock.calls[0][0];
    expect(take).toBe(6);
    expect(where).toMatchObject({
      type: 'Training Data',
      virusScanResult: 'Pending',
      modelVersion: {
        model: {
          deletedAt: null,
          tosViolation: false,
          status: { notIn: ['Deleted', 'UnpublishedViolation'] },
          OR: [{ mode: null }, { mode: { not: 'TakenDown' } }],
        },
      },
    });
    expect(where.scanRequestedAt.not).toBeNull();
    const waited = Date.now() - where.scanRequestedAt.lt.getTime();
    expect(waited).toBeGreaterThanOrEqual(60 * 60_000);
    expect(waited).toBeLessThan(60 * 60_000 + 5_000);
    // Nor claims one whose submission was reset between the read and the claim.
    const [, , , neverSubmitted] = dbMock.dbWrite.$queryRaw.mock.calls[0];
    expect(neverSubmitted).toBe(false);
  });

  it('resubmits a stalled zip and counts the accepted resubmit for that zip', async () => {
    redisMock.redis.get.mockResolvedValue('2');

    const result = await healStalledTrainingDataScans();

    expect(h.submitWorkflow).toHaveBeenCalledTimes(1);
    const [key] = redisMock.redis.incrBy.mock.calls[0];
    expect(redisMock.redis.get).toHaveBeenCalledWith(key);
    expect(key).toMatch(/^system:training-data-scan:heal-attempts:3:[0-9a-f]{16}$/);
    // The count is created with its 14-day TTL, never as a TTL-less key.
    expect(healSetCalls).toEqual([[key, { NX: true, EX: 14 * 24 * 60 * 60 }]]);
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(result).toMatchObject({ picked: 1, submitted: 1, gaveUp: [] });
  });

  it('marks the zip Error, and submits nothing, after three accepted resubmits', async () => {
    redisMock.redis.get.mockResolvedValue('3');

    const result = await healStalledTrainingDataScans();

    expect(h.submitWorkflow).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledWith({
      where: { id: 3, url: stalled.url, type: 'Training Data', virusScanResult: 'Pending' },
      // The message the givenUp requeue takes back.
      data: expect.objectContaining({
        virusScanResult: 'Error',
        virusScanMessage: TRAINING_DATA_SCAN_GAVE_UP,
      }),
    });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith({
      type: 'error',
      name: 'training-data-scan-gave-up',
      fileId: 3,
      reason: 'no verdict after 3 resubmits',
    });
    expect(result).toMatchObject({ gaveUp: [3], submitted: 0 });
  });

  it('gives up on no zip through an outage: a refused resubmit is not counted', async () => {
    h.submitWorkflow.mockRejectedValue(new Error('orchestrator down'));
    let count = 0;
    redisMock.redis.get.mockImplementation(async () => String(count));
    redisMock.redis.incrBy.mockImplementation(async () => ++count);

    for (let run = 0; run < 6; run++) await healStalledTrainingDataScans();

    expect(h.submitWorkflow).toHaveBeenCalledTimes(6);
    expect(redisMock.redis.incrBy).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith({
      type: 'warning',
      name: 'training-data-scan-heal-submit-failed',
      count: 1,
    });
  });

  it('leaves a zip too large to copy Pending, uncounted, and not logged as a failed resubmit', async () => {
    loggingMock.logToAxiom.mockClear();
    h.fetch.mockImplementation(async () => source({ length: String(5 * 1024 ** 3) }));

    const result = await healStalledTrainingDataScans();

    expect(h.submitWorkflow).not.toHaveBeenCalled();
    expect(redisMock.redis.incrBy).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(loggingMock.logToAxiom).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'training-data-scan-heal-submit-failed' })
    );
    expect(result).toMatchObject({ submitted: 0, gaveUp: [] });
  });

  describe('a zip whose source answers', () => {
    const counts = new Map<string, number>();
    beforeEach(() => {
      counts.clear();
      redisMock.redis.get.mockImplementation(async (key: string) =>
        counts.has(key) ? String(counts.get(key)) : null
      );
      redisMock.redis.incrBy.mockImplementation(async (key: string) => {
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return counts.get(key);
      });
      redisMock.redis.decrBy.mockImplementation(async (key: string) => {
        counts.set(key, (counts.get(key) ?? 0) - 1);
        return counts.get(key);
      });
    });
    const gaveUp = () => dbMock.dbWrite.modelFile.updateMany.mock.calls.length > 0;

    it('a definite absence 24 times, is marked Error', async () => {
      h.resolveDownloadUrl.mockRejectedValue(new Error('404'));
      h.isDefiniteNotFound.mockReturnValue(true);

      for (let run = 0; run < 24; run++) await healStalledTrainingDataScans();
      expect(gaveUp()).toBe(false);
      await healStalledTrainingDataScans();

      expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ virusScanResult: 'Error' }) })
      );
    });

    it('a zip read answering 404 24 times, is marked Error', async () => {
      h.fetch.mockImplementation(async () => source({ status: 404 }));

      for (let run = 0; run < 24; run++) await healStalledTrainingDataScans();
      expect(gaveUp()).toBe(false);
      await healStalledTrainingDataScans();

      expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ virusScanResult: 'Error' }) })
      );
    });

    it('a zip read answering 503 30 times, stays Pending', async () => {
      h.fetch.mockImplementation(async () => source({ status: 503 }));

      for (let run = 0; run < 30; run++) await healStalledTrainingDataScans();

      expect(gaveUp()).toBe(false);
      expect(counts.size).toBe(0);
    });

    it('a transient failure 30 times, stays Pending', async () => {
      h.resolveDownloadUrl.mockRejectedValue(new Error('503'));

      for (let run = 0; run < 30; run++) await healStalledTrainingDataScans();

      expect(gaveUp()).toBe(false);
      expect(counts.size).toBe(0);
    });

    it('a clean scan whose object could not be confirmed, again and again, stays Pending', async () => {
      for (let run = 0; run < 5; run++) {
        await healStalledTrainingDataScans();
        expect(h.submitWorkflow.mock.calls[run][0].body.metadata.op).toBe('self-heal');
        // The verdict's re-check failed: the webhook takes the resubmit back.
        await uncountUnconfirmedResubmit({
          fileId: stalled.id,
          url: stalled.url,
          op: 'self-heal',
          workflowId: `wf-${run}`,
        });
      }

      expect(gaveUp()).toBe(false);
      expect(h.submitWorkflow).toHaveBeenCalledTimes(5);
    });

    it('takes back no more than it counted', async () => {
      await uncountUnconfirmedResubmit({
        fileId: stalled.id,
        url: stalled.url,
        op: 'self-heal',
        workflowId: 'wf-x',
      });
      for (let run = 0; run < 3; run++) await healStalledTrainingDataScans();
      await healStalledTrainingDataScans();

      expect(gaveUp()).toBe(true);
    });

    // DECRBY on a missing key creates it with no TTL; the count must still expire.
    it('a take-back of a resubmit it never counted leaves the count expiring', async () => {
      redisMock.redis.expire.mockClear();
      await uncountUnconfirmedResubmit({
        fileId: stalled.id,
        url: stalled.url,
        op: 'self-heal',
        workflowId: 'wf-uncounted',
      });

      const accepted = [...counts.keys()].find((key) =>
        key.startsWith('system:training-data-scan:heal-attempts:3:')
      );
      expect(accepted).toBeDefined();
      expect(counts.get(accepted!)).toBe(0);
      expect(redisMock.redis.expire).toHaveBeenCalledWith(accepted, 14 * 24 * 60 * 60);
    });

    it('keeps its counts on the cache cluster, not in system Redis', async () => {
      redisMock.sysRedis.incrBy.mockClear();
      redisMock.sysRedis.get.mockClear();
      await healStalledTrainingDataScans();
      await uncountUnconfirmedResubmit({
        fileId: stalled.id,
        url: stalled.url,
        op: 'self-heal',
        workflowId: 'wf-cluster',
      });

      expect(redisMock.redis.incrBy).toHaveBeenCalled();
      expect(redisMock.sysRedis.incrBy).not.toHaveBeenCalled();
      expect(redisMock.sysRedis.get).not.toHaveBeenCalled();
    });

    it('takes a workflow back once, however often its callback comes', async () => {
      for (let run = 0; run < 2; run++) await healStalledTrainingDataScans();
      for (let i = 0; i < 3; i++)
        await uncountUnconfirmedResubmit({
          fileId: stalled.id,
          url: stalled.url,
          op: 'self-heal',
          workflowId: 'wf-0',
        });
      for (let run = 0; run < 2; run++) await healStalledTrainingDataScans();
      expect(gaveUp()).toBe(false);
      await healStalledTrainingDataScans();

      // 2 accepted, 1 taken back, 2 more accepted: the next claim reaches the cap of 3.
      expect(gaveUp()).toBe(true);
    });

    it('a clean scan that never confirms, 24 times, is marked Error', async () => {
      for (let run = 0; run < 24; run++) {
        await healStalledTrainingDataScans();
        await uncountUnconfirmedResubmit({
          fileId: stalled.id,
          url: stalled.url,
          op: 'self-heal',
          workflowId: `wf-${run}`,
        });
      }
      expect(gaveUp()).toBe(false);
      await healStalledTrainingDataScans();

      expect(gaveUp()).toBe(true);
    });

    it('with no ETag 24 times, is marked Error', async () => {
      h.fetch.mockImplementation(async () => source({ etag: null }));

      for (let run = 0; run < 25; run++) await healStalledTrainingDataScans();

      expect(gaveUp()).toBe(true);
    });

    // Every submit counts toward the one per-zip cap (#12426).
    it('counts the Pending requeue toward the cap: after three requeues the heal gives up', async () => {
      for (let run = 0; run < 3; run++)
        await requeuePendingTrainingDataScans({ limit: 6, dryRun: false });
      expect(h.submitWorkflow).toHaveBeenCalledTimes(3);
      await healStalledTrainingDataScans();

      expect(h.submitWorkflow).toHaveBeenCalledTimes(3);
      expect(gaveUp()).toBe(true);
    });

    it.each([
      ['takes back a requeue whose clean verdict was not confirmed', 'requeue', true],
      [
        'takes back a givenUp requeue whose clean verdict was not confirmed',
        'requeue-given-up',
        true,
      ],
      ['takes back a reverify whose clean verdict was not confirmed', 'reverify', true],
      ['takes back nothing for an upload, which was never counted', 'createFileHandler', false],
    ])('%s', async (_, op, takenBack) => {
      await requeuePendingTrainingDataScans({ limit: 6, dryRun: false });
      await uncountUnconfirmedResubmit({
        fileId: stalled.id,
        url: stalled.url,
        workflowId: 'wf-requeue',
        op,
      });
      for (let run = 0; run < 2; run++) await healStalledTrainingDataScans();
      await healStalledTrainingDataScans();

      // 1 requeue (taken back or not) and 2 heal resubmits: the third heal turn reaches the cap
      // only if the requeue still counts.
      expect(gaveUp()).toBe(!takenBack);
    });
  });

  it('counts, gives up on and submits nothing it did not claim', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([]);
    redisMock.redis.get.mockResolvedValue('3');

    await healStalledTrainingDataScans();

    expect(redisMock.redis.get).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
    expect(h.submitWorkflow).not.toHaveBeenCalled();
  });

  it('keeps one count per zip: the same zip again, a new zip afresh', async () => {
    dbMock.dbWrite.modelFile.findMany
      .mockResolvedValueOnce([stalled])
      .mockResolvedValueOnce([stalled])
      .mockResolvedValueOnce([{ ...stalled, url: 'https://bucket/3-new.zip' }]);

    for (let run = 0; run < 3; run++) await healStalledTrainingDataScans();

    const [[first], [again], [fresh]] = redisMock.redis.incrBy.mock.calls;
    expect(again).toBe(first);
    expect(fresh).not.toBe(first);
  });

  it('neither resubmits nor gives up when the count cannot be read', async () => {
    redisMock.redis.get.mockRejectedValue(new Error('redis down'));

    await healStalledTrainingDataScans();

    expect(h.submitWorkflow).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.updateMany).not.toHaveBeenCalled();
  });

  // The heal comes back to a zip about every 11 days; each count must renew the 14-day TTL.
  it('reaches the cap when the zip comes round only every 11 days', async () => {
    const DAY = 24 * 60 * 60_000;
    const store = new Map<string, { value: number; expiresAt: number }>();
    const live = (key: string) => {
      const entry = store.get(key);
      if (entry && entry.expiresAt <= Date.now()) store.delete(key);
      return store.get(key);
    };
    redisMock.redis.get.mockImplementation(async (key: string) => {
      const entry = live(key);
      return entry ? String(entry.value) : null;
    });
    redisMock.redis.incrBy.mockImplementation(async (key: string, by: number) => {
      const entry = live(key) ?? { value: 0, expiresAt: Infinity };
      entry.value += by;
      store.set(key, entry);
      return entry.value;
    });
    redisMock.redis.expire.mockImplementation(async (key: string, seconds: number) => {
      const entry = live(key);
      if (entry) entry.expiresAt = Date.now() + seconds * 1000;
      return entry ? 1 : 0;
    });
    redisMock.redis.multi.mockImplementation(() => {
      const queued: Array<() => unknown> = [];
      const chain = {
        set: vi.fn((key: string, _value: string, opts: { NX: boolean; EX: number }) => {
          queued.push(() => {
            if (!live(key)) store.set(key, { value: 0, expiresAt: Date.now() + opts.EX * 1000 });
            return 'OK';
          });
          return chain;
        }),
        incr: vi.fn((key: string) => {
          queued.push(() => redisMock.redis.incrBy(key, 1));
          return chain;
        }),
        exec: vi.fn(async () => {
          const replies = [];
          for (const op of queued) replies.push(await op());
          return replies;
        }),
      };
      return chain;
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const start = Date.now();
      // Three accepted resubmits, then the fourth turn gives up.
      for (let turn = 0; turn < 4; turn++) {
        vi.setSystemTime(start + turn * 11 * DAY);
        await healStalledTrainingDataScans();
      }
    } finally {
      vi.useRealTimers();
    }

    expect(h.submitWorkflow).toHaveBeenCalledTimes(3);
    expect(dbMock.dbWrite.modelFile.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ virusScanResult: 'Error' }) })
    );
  });
});

// Deliberate wording: ask before changing it.
it('tells the owner of a refused zip only that it cannot be published', () => {
  expect(TRAINING_DATA_REFUSED).toBe("This zip can't be published.");
});

describe('extractionFailedTooOften', () => {
  const zip = { fileId: 9, url: 'https://bucket/9.zip' };
  const counts = new Map<string, number>();
  beforeEach(() => {
    counts.clear();
    redisMock.redis.get
      .mockReset()
      .mockImplementation(async (key: string) =>
        counts.has(key) ? String(counts.get(key)) : null
      );
    redisMock.redis.incrBy.mockReset().mockImplementation(async (key: string, by: number) => {
      counts.set(key, (counts.get(key) ?? 0) + by);
      return counts.get(key);
    });
    const claimed = new Set<string>();
    redisMock.redis.set
      .mockReset()
      .mockImplementation(async (key: string) =>
        claimed.has(key) ? null : (claimed.add(key), 'OK')
      );
    redisMock.redis.multi.mockReset().mockImplementation(() => {
      const queued: Array<() => unknown> = [];
      const chain = {
        set: vi.fn(() => (queued.push(() => 'OK'), chain)),
        incr: vi.fn((key: string) => (queued.push(() => redisMock.redis.incrBy(key, 1)), chain)),
        exec: vi.fn(async () => Promise.all(queued.map((op) => op()))),
      };
      return chain;
    });
  });

  // The second failed listing gives the zip up (#12426).
  it('gives up on the second failed listing, counting a callback delivered twice once', async () => {
    expect(await extractionFailedTooOften({ ...zip, workflowId: 'wf-1' })).toBe(false);
    expect(await extractionFailedTooOften({ ...zip, workflowId: 'wf-1' })).toBe(false);
    expect(await extractionFailedTooOften({ ...zip, workflowId: 'wf-2' })).toBe(true);
    // A redelivery of the give-up still gives up.
    expect(await extractionFailedTooOften({ ...zip, workflowId: 'wf-2' })).toBe(true);
  });

  it('counts per zip: another zip on the same file starts again', async () => {
    await extractionFailedTooOften({ ...zip, workflowId: 'wf-1' });
    expect(
      await extractionFailedTooOften({
        ...zip,
        url: 'https://bucket/9-new.zip',
        workflowId: 'wf-2',
      })
    ).toBe(false);
  });

  it('leaves the zip Pending when the count cannot be kept', async () => {
    redisMock.redis.set.mockRejectedValue(new Error('redis down'));
    redisMock.redis.incrBy.mockRejectedValue(new Error('redis down'));
    await extractionFailedTooOften({ ...zip, workflowId: 'wf-1' });
    expect(await extractionFailedTooOften({ ...zip, workflowId: 'wf-2' })).toBe(false);
  });
});

/** The requeues against a real Postgres: which rows go back to Pending, and which are left alone. */
describe('Training Data scan requeues', () => {
  const SCHEMA = `
    CREATE TYPE "ScanResultCode" AS ENUM ('Pending', 'Success', 'Danger', 'Error');
    CREATE TABLE "ModelFile" (
      id int PRIMARY KEY, url text NOT NULL, type text NOT NULL, "modelVersionId" int NOT NULL,
      "sizeKB" float8 NOT NULL, "virusScanResult" "ScanResultCode" NOT NULL, "virusScanMessage" text,
      "scanRequestedAt" timestamp(3), "scannedAt" timestamp(3), "rawScanResult" jsonb, metadata jsonb
    );
  `;
  const zip = (id: number) => `https://bucket/${id}.zip`;
  const REQUEUE_ZIP_BYTES = 118_392_703;

  /**
   * A stored orchestrator scan result whose summary reports these MiB scanned and read, with the zip
   * size the scan recorded (none on a result stored before it did).
   */
  const stored = (scannedMB: string, readMB: string, size?: number) => ({
    source: 'orchestrator',
    workflowId: 'wf-0',
    ...(size !== undefined && { size }),
    steps: [
      {
        $type: 'modelClamScan',
        output: {
          status: 'clean',
          output: `blob.bin: OK\n----------- SCAN SUMMARY -----------\nScanned files: 1\nInfected files: 0\nData scanned: ${scannedMB} MB\nData read: ${readMB} MB (ratio 0.00:1)`,
        },
      },
    ],
  });
  const HOLLOW = stored('0.00', '112.91');
  const WHOLE = stored('230.40', '112.91');
  const wholeWith = (line: string) => {
    const [step] = WHOLE.steps;
    return {
      ...WHOLE,
      steps: [{ ...step, output: { ...step.output, output: `${line}\n${step.output.output}` } }],
    };
  };

  /** The window a rescan covers, and a verdict written inside and outside it. */
  const WINDOW = { from: new Date('2026-12-01T00:00Z'), to: new Date('2026-12-08T00:00Z') };
  const INSIDE = new Date('2026-12-03T00:00Z');
  const OUTSIDE = new Date('2026-11-20T00:00Z');

  let db: Awaited<ReturnType<typeof startPglitePrisma>>;
  beforeAll(async () => {
    db = await startPglitePrisma(SCHEMA);
  }, 60_000);
  afterAll(async () => db?.stop());

  beforeEach(async () => {
    const { prisma } = db;
    dbMock.dbWrite.modelFile.updateMany
      .mockReset()
      .mockImplementation(((a: never) => prisma.modelFile.updateMany(a)) as never);
    dbMock.dbWrite.modelFile.update
      .mockReset()
      .mockImplementation(((a: never) => prisma.modelFile.update(a)) as never);
    dbMock.dbWrite.$queryRaw
      .mockReset()
      .mockImplementation(((...a: never[]) =>
        (prisma.$queryRaw as (...b: never[]) => unknown)(...a)) as never);
    h.fetch.mockReset().mockImplementation(async (input: string) =>
      input.endsWith('/v2/consumer/blobs')
        ? new Response(JSON.stringify({ id: 'BLOB1' }))
        : new Response('zipbytes', {
            headers: { 'content-length': String(REQUEUE_ZIP_BYTES), etag: '"e1"' },
          })
    );
    redisMock.redis.del.mockClear();
    await db.pg.exec(`TRUNCATE "ModelFile"`);
  });

  const insert = async (
    id: number,
    virusScanResult: string,
    {
      message = null,
      raw = null,
      scannedAt = OUTSIDE,
      sizeKB = REQUEUE_ZIP_BYTES / 1024,
    }: { message?: string | null; raw?: object | null; scannedAt?: Date; sizeKB?: number } = {}
  ) =>
    db.pg.query(
      `INSERT INTO "ModelFile" (id, url, type, "modelVersionId", "sizeKB", "virusScanResult",
         "virusScanMessage", "scanRequestedAt", "scannedAt", "rawScanResult")
       VALUES ($1, $2, 'Training Data', 7, $3, $4, $5, now() - interval '2 days', $6, $7)`,
      [id, zip(id), sizeKB, virusScanResult, message, scannedAt, raw && JSON.stringify(raw)]
    );
  const row = async (id: number) =>
    (
      await db.pg.query<{ virusScanResult: string; virusScanMessage: string | null }>(
        `SELECT "virusScanResult", "virusScanMessage" FROM "ModelFile" WHERE id = $1`,
        [id]
      )
    ).rows[0];
  const submittedIds = () =>
    h.submitWorkflow.mock.calls.map(([{ body }]) => body.metadata.fileId as number);
  /** What the page read returns: the rows as they were when the page was read. */
  const pageRead = (rows: unknown[]) =>
    dbMock.dbRead.modelFile.findMany.mockReset().mockResolvedValue(rows as never);

  describe('givenUp', () => {
    const read = (id: number, url = zip(id)) => ({ id, url, modelVersionId: 7 });
    beforeEach(() => dbMock.dbRead.modelFile.count.mockReset().mockResolvedValue(1));

    it('selects only Training Data the self-heal gave up on', async () => {
      pageRead([]);
      await requeueGivenUpTrainingDataScans({ limit: 5, dryRun: true });
      const { where } = dbMock.dbRead.modelFile.findMany.mock.calls[0][0] as never as {
        where: Record<string, unknown>;
      };
      expect(where).toMatchObject({
        type: 'Training Data',
        virusScanResult: 'Error',
        virusScanMessage: TRAINING_DATA_SCAN_GAVE_UP,
        sizeKB: { gt: 0 },
      });
    });

    it('puts a given-up zip back to Pending and submits it, with its self-heal counts cleared', async () => {
      await insert(1, 'Error', { message: TRAINING_DATA_SCAN_GAVE_UP });
      pageRead([read(1)]);

      const result = await requeueGivenUpTrainingDataScans({ limit: 5, dryRun: false });

      expect(await row(1)).toEqual({ virusScanResult: 'Pending', virusScanMessage: null });
      expect(submittedIds()).toEqual([1]);
      expect(result).toMatchObject({ page: 1, submitted: 1, failed: [] });
      const cleared = redisMock.redis.del.mock.calls.map(([key]) => String(key));
      for (const count of ['heal-attempts', 'heal-unreadable', 'extraction-failures'])
        expect(cleared).toContainEqual(
          expect.stringMatching(new RegExp(`^system:training-data-scan:${count}:1:`))
        );
    });

    it('leaves a Danger, another Error and a swapped zip alone, though the page read them', async () => {
      await insert(2, 'Danger', { message: TRAINING_DATA_SCAN_GAVE_UP });
      await insert(3, 'Error', { message: 'The virus scan read no files' });
      await insert(4, 'Error', { message: TRAINING_DATA_SCAN_GAVE_UP });
      // Read as given up; since then 2 turned Danger, 3 another Error, and 4 holds another zip.
      pageRead([read(2), read(3), read(4, 'https://bucket/old.zip')]);

      const result = await requeueGivenUpTrainingDataScans({ limit: 5, dryRun: false });

      expect((await row(2)).virusScanResult).toBe('Danger');
      expect(await row(3)).toEqual({
        virusScanResult: 'Error',
        virusScanMessage: 'The virus scan read no files',
      });
      expect((await row(4)).virusScanResult).toBe('Error');
      expect(submittedIds()).toEqual([]);
      expect(result).toMatchObject({ page: 0, submitted: 0 });
    });
  });

  describe('reverify', () => {
    const read = async (id: number) =>
      (
        await db.pg.query(
          `SELECT id, url, "modelVersionId", "sizeKB", "scannedAt", "rawScanResult"
           FROM "ModelFile" WHERE id = $1`,
          [id]
        )
      ).rows[0];

    it('puts back a Success whose stored scan did not read the zip, and submits it', async () => {
      await insert(1, 'Success', { raw: HOLLOW });
      await insert(2, 'Success', { raw: WHOLE });
      pageRead([await read(1), await read(2)]);

      const result = await reverifyTrainingDataScans({ limit: 5, dryRun: false });

      expect((await row(1)).virusScanResult).toBe('Pending');
      expect((await row(2)).virusScanResult).toBe('Success');
      expect(submittedIds()).toEqual([1]);
      expect(result).toMatchObject({ read: 2, due: 1, submitted: 1 });
    });

    it.each([
      '/tmp/x.zip: Win.Test.EICAR_HDB-1 FOUND',
      '/tmp/x.zip: Heuristics.Limits.Exceeded.MaxFileSize FOUND',
    ])('puts back a Success whose stored scan read the whole zip but names %s', async (line) => {
      await insert(1, 'Success', { raw: wholeWith(line) });
      await insert(2, 'Success', { raw: WHOLE });
      pageRead([await read(1), await read(2)]);

      await reverifyTrainingDataScans({ limit: 5, dryRun: false });

      expect((await row(1)).virusScanResult).toBe('Pending');
      expect((await row(2)).virusScanResult).toBe('Success');
      expect(submittedIds()).toEqual([1]);
    });

    it('takes a Success written inside the window, and none outside it', async () => {
      await insert(1, 'Success', { raw: WHOLE, scannedAt: INSIDE });
      await insert(2, 'Success', { raw: WHOLE, scannedAt: OUTSIDE });
      pageRead([await read(1), await read(2)]);

      await reverifyTrainingDataScans({ limit: 5, dryRun: false, window: WINDOW });

      expect((await row(1)).virusScanResult).toBe('Pending');
      expect((await row(2)).virusScanResult).toBe('Success');
      expect(submittedIds()).toEqual([1]);
    });

    it('leaves a row whose verdict changed since the page read it', async () => {
      await insert(1, 'Success', { raw: HOLLOW });
      await insert(2, 'Success', { raw: HOLLOW });
      pageRead([await read(1), await read(2)]);
      // Since the read: 1 turned Danger, 2 was scanned again in full.
      await db.pg.query(`UPDATE "ModelFile" SET "virusScanResult" = 'Danger' WHERE id = 1`);
      await db.pg.query(`UPDATE "ModelFile" SET "rawScanResult" = $1 WHERE id = 2`, [
        JSON.stringify(WHOLE),
      ]);

      await reverifyTrainingDataScans({ limit: 5, dryRun: false });

      expect((await row(1)).virusScanResult).toBe('Danger');
      expect((await row(2)).virusScanResult).toBe('Success');
      expect(submittedIds()).toEqual([]);
    });

    it('counts on a dry run and changes nothing', async () => {
      await insert(1, 'Success', { raw: HOLLOW });
      pageRead([await read(1)]);

      expect(await reverifyTrainingDataScans({ limit: 5, dryRun: true })).toEqual({
        dryRun: true,
        read: 1,
        due: 1,
        dueOverCopyLimit: 0,
        nextAfterId: null,
      });
      expect((await row(1)).virusScanResult).toBe('Success');
    });

    it("judges a short read by the size the scan recorded, not the row's own", async () => {
      // The row claims a tiny zip; the scan recorded the real one, which it read only part of.
      await insert(1, 'Success', { raw: stored('50.00', '50.00', REQUEUE_ZIP_BYTES), sizeKB: 1 });
      // Stored before scans recorded a size: judged on its totals alone, which show it inspected.
      await insert(2, 'Success', { raw: stored('50.00', '50.00') });
      pageRead([await read(1), await read(2)]);

      await reverifyTrainingDataScans({ limit: 5, dryRun: false });

      expect(submittedIds()).toEqual([1]);
    });

    it('leaves a Success with no orchestrator summary, unless it is in the window', async () => {
      await insert(1, 'Success', { raw: null });
      await insert(2, 'Success', { raw: { source: 'model-scanner', steps: [] } });
      await insert(3, 'Success', { raw: { source: 'model-scanner' }, scannedAt: INSIDE });
      // The window's end is not in it.
      await insert(4, 'Success', { raw: null, scannedAt: WINDOW.to });
      pageRead([await read(1), await read(2), await read(3), await read(4)]);

      await reverifyTrainingDataScans({ limit: 5, dryRun: false, window: WINDOW });

      expect(submittedIds()).toEqual([3]);
    });

    it('pages without skipping a row, and counts the zips too large to copy', async () => {
      await insert(1, 'Success', { raw: HOLLOW });
      await insert(2, 'Success', { raw: HOLLOW, sizeKB: 5 * 1024 ** 2 });
      pageRead([await read(1), await read(2)]);

      const first = await reverifyTrainingDataScans({ limit: 1, dryRun: true });
      expect(first).toMatchObject({ due: 1, dueOverCopyLimit: 0, nextAfterId: 1 });

      pageRead([await read(2)]);
      const second = await reverifyTrainingDataScans({ limit: 1, afterId: 1, dryRun: true });
      expect(second).toMatchObject({ due: 1, dueOverCopyLimit: 1 });
      expect(
        (dbMock.dbRead.modelFile.findMany.mock.calls[0][0] as never as { where: { id: unknown } })
          .where.id
      ).toEqual({ gt: 1 });
    });
  });
});
