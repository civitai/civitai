import { TRPCError } from '@trpc/server';
import JSZip from 'jszip';
import type { Readable } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import type * as ModelFileService from '~/server/services/model-file.service';
import type * as S3Utils from '~/utils/s3-utils';

/** A Training Studio publish leaves a 0-byte `Training Data` placeholder; the archive job must turn
 *  it into the run's real dataset zip, or say plainly that it can't. */

const uploads = vi.hoisted(() => ({ stored: [] as Buffer[], aborted: 0 }));
vi.mock('@aws-sdk/lib-storage', () => {
  const Upload = class {
    private body: Readable;
    private aborted = false;
    constructor({ params }: { params: { Body: Readable } }) {
      this.body = params.Body;
    }
    async done() {
      const chunks: Buffer[] = [];
      for await (const chunk of this.body) chunks.push(chunk as Buffer);
      // As lib-storage does: an aborted upload's done() rejects with its own message.
      if (this.aborted) throw new Error('Upload aborted.');
      uploads.stored.push(Buffer.concat(chunks));
    }
    async abort() {
      this.aborted = true;
      uploads.aborted += 1;
    }
  };
  return { Upload, default: { Upload } };
});
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getUploadS3Client: () => ({}),
  getUploadBucket: () => 'bucket',
  getGetUrlByKey: async (key: string) => ({ url: `https://storage.example/bucket/${key}?sig=1` }),
}));
const registerFileLocation = vi.hoisted(() => vi.fn());
vi.mock('~/utils/storage-resolver', () => ({ registerFileLocation }));
const getOrchestratorToken = vi.hoisted(() => vi.fn());
vi.mock('~/server/orchestrator/get-orchestrator-token', () => ({ getOrchestratorToken }));
vi.mock('~/server/services/orchestrator/client', () => ({
  createOrchestratorClient: () => ({ getConfig: () => ({ baseUrl: 'https://orch.example/' }) }),
}));
const getWorkflow = vi.hoisted(() => vi.fn());
vi.mock('~/server/services/orchestrator/workflows', () => ({ getWorkflow }));
const submitTrainingDataScanSafe = vi.hoisted(() => vi.fn(async () => true));
const resolveTrainingDataSource = vi.hoisted(() => vi.fn());
vi.mock('~/server/services/training-data-scan.service', () => ({
  submitTrainingDataScanSafe,
  resolveTrainingDataSource,
}));
const deleteFilesForModelVersionCache = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('~/server/services/model-file.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelFileService>()),
  deleteFilesForModelVersionCache,
}));

const { archiveStudioDataset, serviceRetryDelayMs } = await import(
  '~/server/services/orchestrator/training/studio-dataset-archive.service'
);

const placeholder = (
  metadata: Record<string, unknown> = {},
  owner: { bannedAt: Date | null; deletedAt: Date | null } = { bannedAt: null, deletedAt: null }
) => ({
  id: 7,
  url: 'https://orch.example/v2/consumer/blobs/E.safetensors',
  sizeKB: 0,
  modelVersionId: 70,
  metadata: {
    selectedEpochUrl: 'https://orch.example/v2/consumer/blobs/E.safetensors',
    ...metadata,
  },
  modelVersion: {
    model: { id: 700, userId: 5, meta: { trainingStudioWorkflowId: 'wf-1' }, user: owner },
  },
});

const workflowWith = (
  items: { air: string; caption?: string }[],
  moderationStatus: string | undefined = 'approved'
) => ({
  id: 'wf-1',
  steps: [
    {
      $type: 'training',
      input: { trainingData: { type: 'blobs', items } },
      output: { moderationStatus },
    },
  ],
});

/** The swap's write: the one update that points the row at a zip. */
const swaps = () =>
  dbMock.dbWrite.modelFile.update.mock.calls
    .map(([args]) => args as { where: unknown; data: Record<string, unknown> })
    .filter((args) => 'url' in args.data);
/** Whether the share-restriction read finds a restricted owner or content. */
const restriction = vi.hoisted(() => ({ on: false }));
/** `rows` for every raw read but the share-restriction read, which answers `restriction.on`. */
const answerQueries = (rows: unknown[]) =>
  dbMock.dbWrite.$queryRaw.mockImplementation(((strings: TemplateStringsArray) =>
    Promise.resolve(
      strings.join('').includes('AS restricted') ? [{ restricted: restriction.on }] : rows
    )) as never);
/** The row the swap locks and re-reads, as the archive sees it at write time. */
const lockedRow = (metadata: Record<string, unknown> = {}) =>
  answerQueries([
    {
      metadata: {
        selectedEpochUrl: 'https://orch.example/v2/consumer/blobs/E.safetensors',
        ...metadata,
      },
    },
  ]);

const fetchMock = vi.fn();
/** A blob the orchestrator rated `nsfwLevel` (PG unless a test says otherwise; null = unrated). */
const blobResponse = (bytes: string, contentType: string, nsfwLevel: string | null = 'pg') =>
  new Response(bytes, {
    status: 200,
    headers: { 'content-type': contentType, ...(nsfwLevel && { 'x-nsfw-level': nsfwLevel }) },
  });

beforeEach(() => {
  uploads.stored = [];
  uploads.aborted = 0;
  registerFileLocation.mockReset().mockResolvedValue(undefined);
  deleteFilesForModelVersionCache.mockClear();
  getWorkflow.mockReset();
  getOrchestratorToken.mockReset().mockResolvedValue('owner-token');
  envMock.set({ ORCHESTRATOR_ACCESS_TOKEN: 'service-token' });
  loggingMock.logToAxiom.mockClear();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  dbMock.dbWrite.modelFile.findUnique.mockReset();
  dbMock.dbWrite.modelFile.update.mockReset().mockResolvedValue({});
  dbMock.dbWrite.$queryRaw.mockReset();
  lockedRow();
  restriction.on = false;
});

describe('archiveStudioDataset', () => {
  it('stores the dataset as a zip of every fetchable blob with its caption, and points the file at it', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    getWorkflow.mockResolvedValue(
      workflowWith([
        { air: 'urn:air:other:blob@AAA.png', caption: 'a red fox' },
        { air: 'https://orch.example/v2/consumer/blobs/BBB.jpeg?sig=x', caption: 'gone' },
        { air: 'CCC', caption: '  ' },
      ])
    );
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes('/AAA.png')) return blobResponse('png-bytes', 'image/png');
      if (url.includes('/BBB.jpeg')) return new Response('', { status: 404 });
      if (url.includes('/CCC')) return blobResponse('webp-bytes', 'image/webp');
      throw new Error(`unexpected ${url}`);
    });

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'archived',
      items: 2,
      skipped: 1,
    });

    expect(uploads.stored).toHaveLength(1);
    const zip = await JSZip.loadAsync(uploads.stored[0]);
    expect(Object.keys(zip.files).sort()).toEqual(['01.png', '01.txt', '03.webp']);
    expect(await zip.file('01.png')!.async('string')).toBe('png-bytes');
    expect(await zip.file('01.txt')!.async('string')).toBe('a red fox');

    const [{ where, data }] = swaps();
    expect(where).toEqual({ id: 7 });
    // The row is locked only while it is still the placeholder.
    const [lockSql, ...lockValues] = dbMock.dbWrite.$queryRaw.mock.calls[0];
    expect(lockSql.join('?').replace(/\s+/g, ' ')).toMatch(
      /WHERE id = \? AND "sizeKB" = 0 AND url = metadata->>'selectedEpochUrl' FOR UPDATE/
    );
    expect(lockValues).toEqual([7]);
    expect(data).toMatchObject({
      url: expect.stringMatching(
        /^https:\/\/storage\.example\/bucket\/training-images\/5\/.+\.zip$/
      ),
      exists: true,
      visibility: 'Private',
      metadata: {
        selectedEpochUrl: 'https://orch.example/v2/consumer/blobs/E.safetensors',
        numImages: 2,
        numCaptions: 1,
        datasetArchive: { status: 'archived', items: 2, skipped: 1 },
      },
    });
    expect(data.sizeKB).toBeGreaterThan(0);
    expect(registerFileLocation).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 7, modelVersionId: 70, modelId: 700 })
    );
  });

  it('marks the placeholder unavailable when the run is gone, without uploading anything', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'unavailable' });

    expect(uploads.stored).toHaveLength(0);
    expect(swaps()).toHaveLength(0);
    expect(dbMock.dbWrite.modelFile.update.mock.calls[0][0].data).toMatchObject({
      visibility: 'Private',
      metadata: { datasetArchive: { status: 'unavailable' } },
    });
    // The cached file list carries visibility too.
    expect(deleteFilesForModelVersionCache).toHaveBeenCalledWith(70);
  });

  it('reads the run of a version added to a model that never came from the Studio', async () => {
    const added = placeholder();
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({
      ...added,
      modelVersion: {
        meta: { trainingStudioWorkflowId: 'wf-added' },
        model: { ...added.modelVersion.model, meta: null },
      },
    });
    getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'unavailable',
      reason: 'workflow no longer exists',
    });
    expect(getWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ path: { workflowId: 'wf-added' } })
    );
  });

  it('never stores an empty zip: a run whose blobs all fail is retried, then given up on', async () => {
    getWorkflow.mockResolvedValue(workflowWith([{ air: 'AAA.png', caption: 'x' }]));
    fetchMock.mockResolvedValue(new Response('', { status: 503 }));

    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'retry',
      attempts: 1,
    });
    expect(dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata).toMatchObject({
      datasetArchiveAttempts: 1,
    });

    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(
      placeholder({ datasetArchiveAttempts: 2 })
    );
    // The cause, not the "Upload aborted." of the upload this run abandons.
    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'unavailable',
      reason: 'failed: none of the dataset blobs could be fetched',
    });

    expect(uploads.stored).toHaveLength(0);
    expect(swaps()).toHaveLength(0);
  });

  it('leaves a file alone once it is no longer a placeholder', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({ ...placeholder(), sizeKB: 1234 });

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'skipped' });
    expect(getWorkflow).not.toHaveBeenCalled();
  });

  it('marks the new zip unscanned and sends it to the virus scan', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    getWorkflow.mockResolvedValue(workflowWith([{ air: 'urn:air:other:blob@AAA.png' }]));
    fetchMock.mockImplementation(async () => blobResponse('png-bytes', 'image/png'));
    submitTrainingDataScanSafe.mockClear();

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });

    const [{ data }] = swaps();
    expect(data).toMatchObject({
      virusScanResult: 'Pending',
      virusScanMessage: null,
      pickleScanResult: 'Pending',
      pickleScanMessage: null,
      scannedAt: null,
    });
    expect(submitTrainingDataScanSafe).toHaveBeenCalledWith(
      { fileId: 7, modelVersionId: 70, url: data.url },
      'studio-dataset-archive'
    );
  });

  it('sends nothing to the scan when the file was not swapped', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({ ...placeholder(), sizeKB: 1234 });
    submitTrainingDataScanSafe.mockClear();

    await archiveStudioDataset(7);

    expect(submitTrainingDataScanSafe).not.toHaveBeenCalled();
  });

  it('leaves alone a file the owner uploaded in its place, even one recorded at size 0', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue({
      ...placeholder(),
      url: 'https://storage.example/bucket/training-images/5/owner-data.zip',
    });

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'skipped' });
    expect(getWorkflow).not.toHaveBeenCalled();
    expect(uploads.stored).toHaveLength(0);
    expect(swaps()).toHaveLength(0);
  });
});

describe('archiveStudioDataset for an owner who can no longer be minted a token', () => {
  const banned = { bannedAt: new Date(), deletedAt: null };
  const readTokens = () =>
    getWorkflow.mock.calls.map(([args]) => (args as { token: string }).token);

  beforeEach(() => {
    getWorkflow.mockResolvedValue(workflowWith([{ air: 'AAA.png', caption: 'x' }]));
    fetchMock.mockResolvedValue(blobResponse('png-bytes', 'image/png'));
  });

  it.each([
    ['banned', banned],
    ['deleted', { bannedAt: null, deletedAt: new Date() }],
  ])('archives a %s owner’s run with the service token, minting nothing', async (_, owner) => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder({}, owner));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
    expect(getOrchestratorToken).not.toHaveBeenCalled();
    expect(readTokens()).toEqual(['service-token']);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: 'Bearer service-token' },
    });
    expect(swaps()[0].data.visibility).toBe('Private');
  });

  it('retries the run instead of storing a partial zip when a blob read is refused', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder({}, banned));
    getWorkflow.mockResolvedValue(workflowWith([{ air: 'AAA.png' }, { air: 'BBB.png' }]));
    fetchMock
      .mockResolvedValueOnce(blobResponse('png-bytes', 'image/png'))
      .mockResolvedValueOnce(new Response(null, { status: 401 }));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry' });
    expect(uploads.stored).toHaveLength(0);
    expect(dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata).not.toHaveProperty(
      'datasetArchive'
    );
  });

  it('still reads an owner in good standing with their own token', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
    expect(getOrchestratorToken).toHaveBeenCalledWith(5, undefined, { allowRestricted: true });
    expect(readTokens()).toEqual(['owner-token']);
  });

  it.each([
    ['a failed read', new Error('orchestrator 500')],
    [
      'a not-found, which the service token cannot tell from no access',
      new TRPCError({ code: 'NOT_FOUND' }),
    ],
  ])('on %s: alerts, gives nothing up and leaves the item queued', async (_, failure) => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(
      placeholder({ datasetArchiveAttempts: 2 }, banned)
    );
    getWorkflow.mockRejectedValue(failure);

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry' });
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'error', name: 'studio-dataset-archive-service-read-failed' })
    );
    // Backs off without giving up: nothing marks the row gone, so the pending query returns it later.
    const written = dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata;
    expect(written).not.toHaveProperty('datasetArchive');
    expect(written).toMatchObject({
      datasetArchiveAttempts: 2,
      datasetArchiveServiceAttempts: 1,
      datasetArchiveRetryAfter: expect.any(String),
    });
    expect(swaps()).toHaveLength(0);
    expect(uploads.stored).toHaveLength(0);
  });

  it('backs off longer on each failure, up to a day', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(
      placeholder({ datasetArchiveServiceAttempts: 3 }, banned)
    );
    getWorkflow.mockRejectedValue(new Error('orchestrator 500'));
    const before = Date.now();

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry', attempts: 4 });
    const { datasetArchiveRetryAfter } =
      dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata;
    expect(Date.parse(datasetArchiveRetryAfter) - before).toBeGreaterThanOrEqual(8 * 3_600_000);
    expect(serviceRetryDelayMs(1)).toBe(3_600_000);
    expect(serviceRetryDelayMs(30)).toBe(24 * 3_600_000);
  });

  it('does not give up on a run the service token reads as having no blob dataset', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder({}, banned));
    getWorkflow.mockResolvedValue({ id: 'wf-1', steps: [] });

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry' });
    expect(dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata).not.toHaveProperty(
      'datasetArchive'
    );
  });

  it('fails safe the same way when no service token is configured', async () => {
    envMock.set({ ORCHESTRATOR_ACCESS_TOKEN: '' });
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder({}, banned));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry' });
    expect(getOrchestratorToken).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelFile.update.mock.calls[0][0].data.metadata).not.toHaveProperty(
      'datasetArchive'
    );
  });

  // The row was read before the ban; the next run sees it and takes the service-token path.
  it('does not count a ban landing mid-run against an owner in good standing', async () => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(
      placeholder({ datasetArchiveAttempts: 2 })
    );
    getOrchestratorToken.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry', attempts: 2 });
    expect(dbMock.dbWrite.modelFile.update).not.toHaveBeenCalled();
  });
});

describe('archiveStudioDataset applies the owner’s sharing choice only to the real zip', () => {
  const items = [
    { air: 'AAA.png', caption: 'a' },
    { air: 'BBB.png', caption: 'b' },
  ];
  const shared = { ownRights: true, shareDataset: true };
  const archive = async () => {
    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
    return swaps()[0].data.visibility;
  };

  beforeEach(() => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    getWorkflow.mockResolvedValue(workflowWith(items));
    fetchMock.mockImplementation(async () => blobResponse('png-bytes', 'image/png'));
  });

  it('a shared, complete, approved dataset with nothing restricted is Public', async () => {
    lockedRow(shared);
    expect(await archive()).toBe('Public');
    expect(swaps()[0].data.metadata).toMatchObject({ datasetArchive: { complete: true } });
  });

  it('reads the choice at write time, not from the row it started with', async () => {
    // The choice landed while the zip was being built: only the locked re-read sees it.
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder({}));
    lockedRow(shared);
    expect(await archive()).toBe('Public');
  });

  it.each([
    ['rights, not shared', { ownRights: true, shareDataset: false }, 'Sensitive'],
    ['no choice', {}, 'Private'],
    ['shared without the rights', { ownRights: false, shareDataset: true }, 'Private'],
  ])('%s is %s', async (_, choice, expected) => {
    lockedRow(choice);
    expect(await archive()).toBe(expected);
  });

  it('a restricted owner or content keeps a shared dataset Private', async () => {
    lockedRow(shared);
    restriction.on = true;
    expect(await archive()).toBe('Private');
  });

  it('a run that is not approved keeps a shared dataset Private', async () => {
    lockedRow(shared);
    getWorkflow.mockResolvedValue(workflowWith(items, 'underReview'));
    expect(await archive()).toBe('Private');
  });

  it('a zip missing any item of the run keeps a shared dataset Private', async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/BBB.png')
        ? new Response('', { status: 404 })
        : blobResponse('png-bytes', 'image/png')
    );
    expect(await archive()).toBe('Private');
    expect(swaps()[0].data.metadata).toMatchObject({ datasetArchive: { complete: false } });
  });

  it('a run listing an item with no readable blob keeps a shared dataset Private', async () => {
    lockedRow(shared);
    getWorkflow.mockResolvedValue(
      workflowWith([...items, { air: 42 } as unknown as { air: string }])
    );
    expect(await archive()).toBe('Private');
    expect(swaps()[0].data.metadata).toMatchObject({
      datasetArchive: { items: 2, complete: false },
    });
  });

  it('records the zip’s rating from every item’s orchestrator rating', async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(
      async (url: string) =>
        new Response('png-bytes', {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'x-nsfw-level': url.includes('/BBB') ? 'R' : 'pg',
          },
        })
    );
    await archive();
    expect(swaps()[0].data.metadata).toMatchObject({ nsfwLevel: 4 | 1 });
  });

  it('a fully rated SFW zip is Public and recorded as fully rated', async () => {
    lockedRow(shared);
    expect(await archive()).toBe('Public');
    expect(swaps()[0].data.metadata).toMatchObject({ nsfwLevel: 1, fullyRated: true });
  });

  it('a partly rated zip stays Private, and an unrated item does not hide a mature one', async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(async (url: string) =>
      blobResponse('png-bytes', 'image/png', url.includes('/BBB') ? null : 'x')
    );
    expect(await archive()).toBe('Private');
    expect(swaps()[0].data.metadata).toMatchObject({ nsfwLevel: 8, fullyRated: false });
    expect(swaps()[0].data.metadata).toMatchObject({ datasetArchive: { complete: false } });
  });

  // A blocked blob never counts as rated, whatever level it carries (as for an extraction entry).
  it.each([
    [
      'says it is withheld',
      () => {
        const res = blobResponse('png-bytes', 'image/png', 'pg');
        res.headers.set('x-blocked-reason', 'Withheld');
        return res;
      },
    ],
    [
      'resolved to the blocked placeholder',
      () => {
        const res = blobResponse('png-bytes', 'image/png', 'pg');
        Object.defineProperty(res, 'url', {
          value: 'https://orch.example/v2/consumer/blobs/blocked/token',
        });
        return res;
      },
    ],
  ])(
    'an item whose blob %s is left out of the zip, unrated, and keeps it Private',
    async (_, blocked) => {
      lockedRow(shared);
      fetchMock.mockImplementation(async (url: string) =>
        url.includes('/BBB') ? blocked() : blobResponse('png-bytes', 'image/png', 'pg')
      );
      expect(await archive()).toBe('Private');
      expect(swaps()[0].data.metadata).toMatchObject({
        nsfwLevel: 1,
        fullyRated: false,
        numImages: 1,
        numCaptions: 1,
        datasetArchive: { items: 1, skipped: 1, blocked: 1, complete: false },
      });
      // Neither the placeholder bytes nor the blocked item's caption reach the zip.
      const zip = await JSZip.loadAsync(uploads.stored[0]);
      expect(Object.keys(zip.files).sort()).toEqual(['01.png', '01.txt']);
    }
  );

  it('reads a /blocked/ path on another host as content, not the placeholder', async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(async () => {
      const res = blobResponse('png-bytes', 'image/png', 'pg');
      Object.defineProperty(res, 'url', {
        value: 'https://cdn.example/v2/consumer/blobs/blocked/token',
      });
      return res;
    });
    expect(await archive()).toBe('Public');
    expect(swaps()[0].data.metadata).toMatchObject({ fullyRated: true, numImages: 2 });
  });

  it("reads the orchestrator's 'none' block header as not blocked", async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(async () => {
      const res = blobResponse('png-bytes', 'image/png', 'pg');
      res.headers.set('x-blocked-reason', 'none');
      return res;
    });
    expect(await archive()).toBe('Public');
    expect(swaps()[0].data.metadata).toMatchObject({ fullyRated: true, numImages: 2 });
  });

  it('a zip with no rated item stays Private and records no rating', async () => {
    lockedRow(shared);
    fetchMock.mockImplementation(async () => blobResponse('png-bytes', 'image/png', null));
    expect(await archive()).toBe('Private');
    expect(swaps()[0].data.metadata).not.toHaveProperty('nsfwLevel');
    expect(swaps()[0].data.metadata).toMatchObject({ fullyRated: false });
  });

  it('a file swapped in while the zip was built is left alone', async () => {
    answerQueries([]);
    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'skipped' });
    expect(swaps()).toHaveLength(0);
  });
});

// The rating probe as a fixture (synthetic, no user content): a blob named like a caption, a
// real caption, and a blob the orchestrator could not rate.
describe('archiveStudioDataset types and rates every entry', () => {
  const PNG = '\x89PNG\r\n\x1a\nfixture';

  beforeEach(() => {
    dbMock.dbWrite.modelFile.findUnique.mockResolvedValue(placeholder());
    lockedRow({ ownRights: true, shareDataset: true });
  });

  const zipNames = async () => Object.keys((await JSZip.loadAsync(uploads.stored[0])).files).sort();

  it('writes an image named like a caption as media, never as a .txt the caption reader skips', async () => {
    getWorkflow.mockResolvedValue(
      workflowWith([
        { air: 'urn:air:other:blob@04.txt', caption: 'a red fox' },
        { air: 'urn:air:other:blob@05.txt', caption: '' },
      ])
    );
    fetchMock.mockImplementation(async (url: string) =>
      url.includes('/04.txt')
        ? blobResponse(PNG, 'image/png', 'pg')
        : blobResponse(PNG, 'application/octet-stream', 'pg')
    );
    await archiveStudioDataset(7);

    const zip = await JSZip.loadAsync(uploads.stored[0]);
    // (a) the image is media with a level; (b) the only .txt is the real caption.
    expect(await zipNames()).toEqual(['01.png', '01.txt', '02.bin']);
    expect(await zip.file('01.png')!.async('string')).toBe(PNG);
    expect(await zip.file('01.txt')!.async('string')).toBe('a red fox');
    expect(swaps()[0].data.metadata).toMatchObject({
      numImages: 2,
      numCaptions: 1,
      nsfwLevel: 1,
      fullyRated: true,
    });
  });

  it('counts an entry the orchestrator could not rate as unrated, so the zip is not fully rated', async () => {
    getWorkflow.mockResolvedValue(
      workflowWith([
        { air: 'AAA.png', caption: 'a' },
        { air: 'BBB.png', caption: 'b' },
      ])
    );
    fetchMock.mockImplementation(async (url: string) =>
      blobResponse(PNG, 'image/png', url.includes('/BBB') ? null : 'pg')
    );
    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
    // (c) every entry is in the zip and either carries a level or leaves the zip unrated.
    expect(await zipNames()).toEqual(['01.png', '01.txt', '02.png', '02.txt']);
    expect(swaps()[0].data.metadata).toMatchObject({ numImages: 2, fullyRated: false });
    expect(swaps()[0].data.visibility).toBe('Private');
  });
});

// A run trained by the in-app trainer and then published through the Studio: its dataset is the zip
// the trainer stored, named by the step's `modelFileId`.
describe('archiveStudioDataset for an in-app trainer run', () => {
  const SOURCE_URL = 'https://b2.example/civitai-modelfiles/training-images/5/60TrainingData.zip';
  const zipRun = {
    id: 'wf-1',
    steps: [
      {
        $type: 'training',
        metadata: { modelFileId: 33 },
        input: { trainingData: { type: 'zip', sourceUrl: 'urn:air:other:zip', count: 35 } },
        output: { moderationStatus: 'approved' },
      },
    ],
  };
  const sourceFile = (overrides: Record<string, unknown> = {}) => ({
    id: 33,
    url: SOURCE_URL,
    sizeKB: 21171,
    type: 'Training Data',
    dataPurged: false,
    metadata: { numImages: 35, numCaptions: 35, trainingResults: { workflowId: 'wf-1' } },
    modelVersion: { model: { userId: 5 } },
    ...overrides,
  });
  const withSource = (source: ReturnType<typeof sourceFile>) =>
    dbMock.dbWrite.modelFile.findUnique.mockImplementation((async ({
      where,
    }: {
      where: { id: number };
    }) => (where.id === 33 ? source : placeholder())) as never);

  beforeEach(() => {
    getWorkflow.mockResolvedValue(zipRun);
    resolveTrainingDataSource.mockReset().mockResolvedValue('https://signed.example/zip?sig=1');
    fetchMock.mockResolvedValue(
      new Response('zip-bytes', { status: 200, headers: { 'content-length': '9' } })
    );
  });

  it('stores a copy of the zip the run trained on, under the version’s own key', async () => {
    withSource(sourceFile());

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'archived',
      items: 35,
      skipped: 0,
    });

    expect(resolveTrainingDataSource).toHaveBeenCalledWith(33, SOURCE_URL);
    expect(fetchMock.mock.calls[0][0]).toBe('https://signed.example/zip?sig=1');
    expect(uploads.stored.map(String)).toEqual(['zip-bytes']);
    const [{ data }] = swaps();
    expect(data.url).toMatch(/^https:\/\/storage\.example\/bucket\/training-images\/5\/.+\.zip$/);
    expect(data.url).not.toBe(SOURCE_URL);
    expect(data).toMatchObject({
      exists: true,
      virusScanResult: 'Pending',
      metadata: {
        numImages: 35,
        numCaptions: 35,
        fullyRated: false,
        datasetArchive: {
          status: 'archived',
          items: 35,
          skipped: 0,
          sourceFileId: 33,
          complete: false,
        },
      },
    });
  });

  it.each([
    ['another user’s', sourceFile({ modelVersion: { model: { userId: 6 } } })],
    ['another run’s', sourceFile({ metadata: { trainingResults: { workflowId: 'wf-2' } } })],
    ['a purged', sourceFile({ dataPurged: true })],
    ['an owner-deleted', sourceFile({ deletedAt: new Date() })],
    ['an empty', sourceFile({ sizeKB: 0 })],
    ['a non-dataset', sourceFile({ type: 'Model' })],
    [
      'a weights-locked version’s',
      sourceFile({
        modelVersion: { flags: ModelVersionFlag.WeightsLocked, model: { userId: 5 } },
      }),
    ],
  ])('copies nothing from %s file', async (_, source) => {
    withSource(source);

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({
      outcome: 'unavailable',
      reason: 'run has no blob dataset',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(uploads.stored).toHaveLength(0);
    expect(swaps()).toHaveLength(0);
  });

  describe('with a fully rated source zip, shared by the owner', () => {
    const rated = () =>
      sourceFile({
        metadata: {
          numImages: 35,
          numCaptions: 35,
          nsfwLevel: 28,
          fullyRated: true,
          trainingResults: { workflowId: 'wf-1' },
        },
      });
    beforeEach(() => {
      lockedRow({ ownRights: true, shareDataset: true });
    });

    it('carries the source rating and is shareable', async () => {
      withSource(rated());

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      const [{ data }] = swaps();
      expect(data.visibility).toBe('Public');
      expect(data.metadata).toMatchObject({
        nsfwLevel: 28,
        fullyRated: true,
        datasetArchive: { complete: true },
      });
    });

    it('is never shareable when the source version is restricted', async () => {
      restriction.on = true;
      withSource(rated());

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      const [{ data }] = swaps();
      expect(data.visibility).toBe('Private');
      expect(data.metadata).toMatchObject({ datasetArchive: { complete: false } });
    });

    it('is not shareable when the run is not approved', async () => {
      withSource(rated());
      getWorkflow.mockResolvedValue({
        ...zipRun,
        steps: [{ ...zipRun.steps[0], output: { moderationStatus: 'underReview' } }],
      });

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      expect(swaps()[0].data.visibility).toBe('Private');
    });
  });

  describe('found by the run it records', () => {
    const byRun = (source: ReturnType<typeof sourceFile>) => {
      withSource(source);
      dbMock.dbRead.modelVersion.findMany.mockResolvedValue([{ id: 60 }, { id: 80 }]);
      dbMock.dbWrite.modelFile.findMany.mockResolvedValue([source]);
    };
    beforeEach(() => {
      dbMock.dbRead.modelVersion.findMany.mockReset();
      dbMock.dbWrite.modelFile.findMany.mockReset();
    });

    it('copies the zip once the workflow is gone, never shareable', async () => {
      byRun(
        sourceFile({
          metadata: { numImages: 35, fullyRated: true, trainingResults: { workflowId: 'wf-1' } },
        })
      );
      lockedRow({ ownRights: true, shareDataset: true });
      getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      expect(dbMock.dbRead.modelVersion.findMany.mock.calls[0][0]).toMatchObject({
        where: { model: { userId: 5 } },
      });
      expect(dbMock.dbWrite.modelFile.findMany.mock.calls[0][0]).toMatchObject({
        where: {
          modelVersionId: { in: [60, 80] },
          type: 'Training Data',
          deletedAt: null,
          metadata: { path: ['trainingResults', 'workflowId'], equals: 'wf-1' },
        },
      });
      expect(uploads.stored.map(String)).toEqual(['zip-bytes']);
      const [{ data }] = swaps();
      expect(data.visibility).toBe('Private');
      expect(data.metadata).toMatchObject({
        datasetArchive: { status: 'archived', sourceFileId: 33, complete: false },
      });
    });

    it('copies it for a closed owner whose run the service token cannot find', async () => {
      byRun(sourceFile());
      dbMock.dbWrite.modelFile.findUnique.mockImplementation((async ({
        where,
      }: {
        where: { id: number };
      }) =>
        where.id === 33
          ? sourceFile()
          : placeholder({}, { bannedAt: new Date(), deletedAt: null })) as never);
      getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
    });

    it('copies it when the live run’s step names a file that records another run', async () => {
      byRun(sourceFile());
      dbMock.dbWrite.modelFile.findUnique.mockImplementation((async ({
        where,
      }: {
        where: { id: number };
      }) =>
        where.id === 33
          ? sourceFile({ metadata: { trainingResults: { workflowId: 'wf-2' } } })
          : placeholder()) as never);

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      expect(swaps()[0].data.metadata).toMatchObject({ datasetArchive: { sourceFileId: 33 } });
    });

    it('skips another version’s Studio dataset row that records the same run', async () => {
      byRun(sourceFile());
      dbMock.dbWrite.modelFile.findMany.mockResolvedValue([
        sourceFile({
          id: 20,
          metadata: {
            selectedEpochUrl: 'https://orch.example/v2/consumer/blobs/E.safetensors',
            trainingResults: { workflowId: 'wf-1' },
          },
        }),
        sourceFile(),
      ]);
      getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'archived' });
      expect(swaps()[0].data.metadata).toMatchObject({ datasetArchive: { sourceFileId: 33 } });
    });

    it.each([
      ['the run does not own', sourceFile({ modelVersion: { model: { userId: 6 } } })],
      ['the owner deleted', sourceFile({ deletedAt: new Date() })],
    ])('still copies nothing %s', async (_, source) => {
      byRun(source);
      getWorkflow.mockRejectedValue(new TRPCError({ code: 'NOT_FOUND' }));

      await expect(archiveStudioDataset(7)).resolves.toMatchObject({
        outcome: 'unavailable',
        reason: 'workflow no longer exists',
      });
      expect(uploads.stored).toHaveLength(0);
    });
  });

  it('retries, rather than giving up, when the zip cannot be read', async () => {
    withSource(sourceFile());
    fetchMock.mockResolvedValue(new Response('', { status: 503 }));

    await expect(archiveStudioDataset(7)).resolves.toMatchObject({ outcome: 'retry', attempts: 1 });
    expect(swaps()).toHaveLength(0);
  });
});
