import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  fillTensorSummaries,
  readTensorSummary,
  resolveFailure,
  tensorSummaryFillCounter,
  type TensorSummaryReader,
} from '~/server/jobs/fill-model-file-tensor-summary';
import { StorageResolverError } from '~/utils/delivery-worker';
import {
  isTransientTensorReadError,
  ModelFileFetchError,
  type ModelTensorSummary,
} from '~/utils/model-tensor-metadata';

type QueuedFile = Parameters<TensorSummaryReader>[0];

const SCANNED_AT = new Date('2026-12-01T00:00:00Z');

const file = (id: number): QueuedFile => ({
  id,
  url: `https://storage.test/${id}`,
  name: `${id}.safetensors`,
  metadata: { format: 'SafeTensor' },
  sizeKB: 1024,
  dataPurged: false,
  replacedAt: null,
  scannedAt: SCANNED_AT,
});

const SUMMARY = { format: 'SafeTensor', precision: 'bf16' } as unknown as ModelTensorSummary;
const hostDown = () => new ModelFileFetchError('Failed to fetch model metadata range: 503', 503);

const writes = () =>
  dbMock.dbWrite.modelFile.updateMany.mock.calls.map(([args]) => ({
    id: args?.where?.id,
    tensorSummary: args?.data?.tensorSummary,
  }));

describe('fillTensorSummaries', () => {
  beforeEach(() => {
    dbMock.dbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 1 });
    vi.mocked(tensorSummaryFillCounter.inc).mockClear();
  });

  it('stores a summary, an unreadable header, and a lone host failure as retryable', async () => {
    const badHeader = 'SafeTensor header is missing or too large to parse safely';
    const read: TensorSummaryReader = async ({ id }) => {
      if (id === 2) throw new Error(badHeader);
      if (id === 3) throw hostDown();
      return SUMMARY;
    };

    const result = await fillTensorSummaries([file(1), file(2), file(3)], read);

    expect(result).toMatchObject({ stored: 1, unreadable: 1, transient: 1, outage: false });
    expect(writes()).toHaveLength(3);
    expect(writes()).toEqual(
      expect.arrayContaining([
        { id: 1, tensorSummary: { ...SUMMARY, version: 1 } },
        { id: 2, tensorSummary: { error: badHeader, version: 1 } },
        { id: 3, tensorSummary: { error: hostDown().message, retryable: true, version: 1 } },
      ])
    );
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'stored' }, 1);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'unreadable' }, 1);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'retryable' }, 1);
    // Only over NULL and on the scan that was read, so an overlapping run cannot overwrite what this
    // one stored, and a file reset mid-read stays queued.
    for (const [args] of dbMock.dbWrite.modelFile.updateMany.mock.calls) {
      expect(args?.where?.tensorSummary).toEqual({ equals: Prisma.DbNull });
      expect(args?.where?.scannedAt).toBe(SCANNED_AT);
    }
  });

  it('treats a file the host says is gone as unreadable, not retryable', async () => {
    const read: TensorSummaryReader = async () => {
      throw new ModelFileFetchError('Failed to fetch model metadata range: 404', 404);
    };

    await fillTensorSummaries([file(1)], read);

    expect(writes()).toEqual([
      { id: 1, tensorSummary: { error: 'Failed to fetch model metadata range: 404', version: 1 } },
    ]);
  });

  it('marks nothing and stops reading when most reads fail on the host', async () => {
    let reads = 0;
    const read: TensorSummaryReader = async () => {
      reads++;
      throw hostDown();
    };
    const files = Array.from({ length: 100 }, (_, i) => file(i + 1));

    const result = await fillTensorSummaries(files, read);

    expect(result.outage).toBe(true);
    expect(writes()).toEqual([]);
    expect(reads).toBeLessThan(files.length);
    // The run finishes without an error, so this count is what shows the outage.
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'deferred' }, reads);
  });
});

describe('readTensorSummary', () => {
  it.each([
    [
      'an unsupported format',
      { name: '1.zip', metadata: { format: 'Other' } },
      'unsupported format',
    ],
    ['purged bytes', { dataPurged: true }, 'file no longer stored'],
    ['a replaced file', { replacedAt: new Date() }, 'file no longer stored'],
  ])('marks %s as unreadable without reading it', async (_case, overrides, message) => {
    const failure = await readTensorSummary({ ...file(1), ...overrides }).catch((e) => e);
    expect(failure).toEqual(new Error(message));
    expect(isTransientTensorReadError(failure)).toBe(false);
  });
});

describe('resolveFailure', () => {
  it.each([
    ['a resolver 404', new StorageResolverError(404, 'not found'), false],
    ['a resolver 503', new StorageResolverError(503, 'unavailable'), true],
    ['a resolver that cannot be reached', new TypeError('fetch failed'), true],
  ])('%s is retryable: %s', (_case, error, retryable) => {
    expect(isTransientTensorReadError(resolveFailure(error))).toBe(retryable);
  });
});
