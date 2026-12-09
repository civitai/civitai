import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { Prisma } from '@prisma/client';
import {
  fillTensorSummaries,
  MAX_STALLED_RUNS,
  nextBackfillProgress,
  stopsOnOutage,
  tensorSummaryFillCounter,
  type TensorSummaryReader,
} from '~/server/jobs/fill-model-file-tensor-summary';
import {
  fillTensorSummary,
  readHeaderSummary,
  readTensorSummary,
  resolveFailure,
} from '~/server/services/tensor-summary-fill.service';
import { StorageResolverError } from '~/utils/delivery-worker';
import {
  isTransientTensorReadError,
  ModelFileFetchError,
  type ModelTensorSummary,
} from '~/utils/model-tensor-metadata';

type QueuedFile = Parameters<TensorSummaryReader>[0];

const SCANNED_AT = new Date('2026-12-01T00:00:00Z');

const file = (id: number, overrides: Partial<QueuedFile> = {}): QueuedFile => ({
  id,
  url: `https://storage.test/${id}`,
  name: `${id}.safetensors`,
  type: 'Model',
  modelType: 'Checkpoint',
  metadata: { format: 'SafeTensor' },
  sizeKB: 1024,
  dataPurged: false,
  replacedAt: null,
  scannedAt: SCANNED_AT,
  tensorSummary: null,
  ...overrides,
});

const SUMMARY = { format: 'SafeTensor', precision: 'bf16' } as unknown as ModelTensorSummary;
const hostDown = () => new ModelFileFetchError('Failed to fetch model metadata range: 503', 503);

const writes = () =>
  dbMock.dbWrite.modelFile.updateMany.mock.calls.map(([args]) => ({
    id: args?.where?.id,
    tensorSummary: args?.data?.tensorSummary,
  }));
const replaced = () =>
  dbMock.dbWrite.modelFile.updateMany.mock.calls.map(
    ([args]) => (args?.where?.tensorSummary as { equals: unknown }).equals
  );
const retryMarker = (error: string, attempts: number) => ({
  error,
  retryable: true,
  attempts,
  retryAt: expect.any(String),
  version: 1,
});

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
        { id: 3, tensorSummary: retryMarker(hostDown().message, 1) },
      ])
    );
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'stored' }, 1);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'unreadable' }, 1);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'retryable' }, 1);
  });

  it('reads a due file again over its retry marker, and gives up once it has failed too often', async () => {
    const marker = (attempts: number) => ({
      version: 1,
      error: 'earlier failure',
      retryable: true,
      attempts,
      retryAt: '2026-12-01T00:00:00.000Z',
    });
    const read: TensorSummaryReader = async () => {
      throw hostDown();
    };

    const result = await fillTensorSummaries(
      [file(1, { tensorSummary: marker(1) }), file(2, { tensorSummary: marker(4) })],
      read
    );

    expect(result.outage).toBe(false);
    expect(writes()).toEqual([
      { id: 1, tensorSummary: retryMarker(hostDown().message, 2) },
      { id: 2, tensorSummary: { error: hostDown().message, hostFailed: true, version: 1 } },
    ]);
    expect(replaced()).toEqual([marker(1), marker(4)]);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'retryable' }, 1);
    expect(tensorSummaryFillCounter.inc).toHaveBeenCalledWith({ result: 'unreadable' }, 1);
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

  it('spends an attempt on a file an outage has pushed back too often', async () => {
    const marker = {
      version: 1,
      error: 'earlier failure',
      retryable: true,
      attempts: 1,
      retryAt: '2026-12-01T00:00:00.000Z',
      postponements: 23,
    };
    const read: TensorSummaryReader = async () => {
      throw hostDown();
    };
    const files = Array.from({ length: 20 }, (_, i) => file(i + 1, { tensorSummary: marker }));

    await fillTensorSummaries(files, read);

    expect(writes().length).toBeGreaterThan(0);
    for (const { tensorSummary } of writes())
      expect(tensorSummary).toEqual(retryMarker(hostDown().message, 2));
  });

  it('stays an outage once it has skipped reads, even if slower reads then succeed', async () => {
    const read: TensorSummaryReader = async ({ id }) => {
      if (id <= 10) throw hostDown();
      await new Promise((resolve) => setTimeout(resolve, 10));
      return SUMMARY;
    };
    const files = Array.from({ length: 30 }, (_, i) => file(i + 1));

    const result = await fillTensorSummaries(files, read);

    expect(result.outage).toBe(true);
  });

  it('in an outage, pushes back a file already marked without spending an attempt', async () => {
    const marker = {
      version: 1,
      error: 'earlier failure',
      retryable: true,
      attempts: 1,
      retryAt: '2026-12-01T00:00:00.000Z',
    };
    const read: TensorSummaryReader = async () => {
      throw hostDown();
    };
    const files = Array.from({ length: 20 }, (_, i) => file(i + 1, { tensorSummary: marker }));

    const result = await fillTensorSummaries(files, read);

    expect(result.outage).toBe(true);
    expect(writes().length).toBeGreaterThan(0);
    expect(
      writes().every(
        (w) =>
          (w.tensorSummary as { attempts: number; retryAt: string }).attempts === 1 &&
          (w.tensorSummary as { retryAt: string }).retryAt > marker.retryAt
      )
    ).toBe(true);
  });

  it('marks every failure once the backfill has stalled on the same files too long', async () => {
    const read: TensorSummaryReader = async () => {
      throw hostDown();
    };
    const files = Array.from({ length: 20 }, (_, i) => file(i + 1));

    const result = await fillTensorSummaries(files, read, undefined, { stopOnOutage: false });

    expect(result.outage).toBe(false);
    expect(writes()).toHaveLength(20);
  });

  it('leaves files pricing reads no precision from untouched', async () => {
    let reads = 0;
    const read: TensorSummaryReader = async () => {
      reads++;
      return SUMMARY;
    };

    await fillTensorSummaries(
      [
        file(1, { name: '1.gguf', metadata: { format: 'GGUF' } }),
        file(2, { modelType: 'LORA' }),
        file(3, { modelType: 'LORA', type: 'Diffusion Model' }),
      ],
      read
    );

    expect(reads).toBe(1);
    expect(writes()).toEqual([{ id: 3, tensorSummary: { ...SUMMARY, version: 1 } }]);
  });

  it('takes the retry marker off a file marked due that is not one pricing reads', async () => {
    const due = { version: 1, error: 'not read yet', retryable: true, attempts: 0, retryAt: 'x' };
    const read: TensorSummaryReader = async () => SUMMARY;

    await fillTensorSummaries(
      [file(1, { name: '1.ckpt', metadata: { format: 'PickleTensor' }, tensorSummary: due })],
      read
    );

    expect(writes()).toEqual([{ id: 1, tensorSummary: Prisma.DbNull }]);
    expect(replaced()).toEqual([due]);
  });

  it("reads an upscaler's torch pickle marked due, and stores its summary", async () => {
    const due = { version: 1, error: 'not read yet', retryable: true, attempts: 0, retryAt: 'x' };
    const read: TensorSummaryReader = async () => SUMMARY;

    await fillTensorSummaries(
      [
        file(1, {
          name: '4x.pt',
          modelType: 'Upscaler',
          metadata: { format: 'PickleTensor' },
          tensorSummary: due,
        }),
      ],
      read
    );

    expect(writes()).toEqual([{ id: 1, tensorSummary: { ...SUMMARY, version: 1 } }]);
    expect(replaced()).toEqual([due]);
  });
});

describe('fillTensorSummary', () => {
  beforeEach(() => {
    dbMock.dbWrite.modelFile.updateMany.mockReset().mockResolvedValue({ count: 1 });
  });

  it('stores nothing for a file pricing reads no precision from', async () => {
    await fillTensorSummary(file(1, { modelType: 'LORA' }));
    expect(writes()).toEqual([]);
  });

  it('marks the file before reading it, then replaces the marker with the outcome', async () => {
    await fillTensorSummary(file(1, { dataPurged: true }));
    expect(writes()).toEqual([
      { id: 1, tensorSummary: retryMarker('not read yet', 0) },
      { id: 1, tensorSummary: { error: 'file no longer stored', version: 1 } },
    ]);
    expect(replaced()).toEqual([Prisma.DbNull, writes()[0].tensorSummary]);
  });

  it("leaves an upscaler's torch pickle due for the fill job instead of reading it", async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      await fillTensorSummary(
        file(1, { name: '4x.pt', modelType: 'Upscaler', metadata: { format: 'PickleTensor' } })
      );
      expect(writes()).toEqual([{ id: 1, tensorSummary: retryMarker('not read yet', 0) }]);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('leaves a file already filled, or changed since, alone', async () => {
    dbMock.dbWrite.modelFile.updateMany.mockResolvedValue({ count: 0 });
    await fillTensorSummary(file(1, { dataPurged: true }));
    expect(writes()).toHaveLength(1);
  });
});

describe('nextBackfillProgress', () => {
  const progress = { cursor: 0, end: 1000 };
  const batch = (length: number) => Array.from({ length }, (_, i) => ({ id: i + 1 }));

  it('moves to the last file of a full batch', () => {
    expect(nextBackfillProgress(progress, batch(200), false)).toEqual({
      cursor: 200,
      end: 1000,
      stalledRuns: 0,
    });
  });

  it('jumps to the end after a short batch', () => {
    expect(nextBackfillProgress(progress, batch(3), false)).toEqual({
      cursor: 1000,
      end: 1000,
      stalledRuns: 0,
    });
  });

  it('stops holding for an outage after enough stalled runs', () => {
    expect(stopsOnOutage({ ...progress, stalledRuns: MAX_STALLED_RUNS - 1 })).toBe(true);
    expect(stopsOnOutage({ ...progress, stalledRuns: MAX_STALLED_RUNS })).toBe(false);
  });

  it('holds during an outage, so the files left NULL are read again', () => {
    expect(nextBackfillProgress(progress, batch(200), true)).toEqual({
      ...progress,
      stalledRuns: 1,
    });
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

describe('readHeaderSummary', () => {
  // A safetensors file: 8-byte little-endian header length, the JSON header, then tensor bytes.
  const header = JSON.stringify({
    'model.diffusion_model.w': { dtype: 'BF16', shape: [2, 2], data_offsets: [0, 8] },
  });
  const bytes = new Uint8Array(8 + header.length + 8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(header.length), true);
  bytes.set(new TextEncoder().encode(header), 8);

  const host = (async (_url: string, init?: RequestInit) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(
      String(new Headers(init?.headers).get('Range'))
    )!;
    return new Response(bytes.slice(Number(start), Number(end) + 1), { status: 206 });
  }) as typeof fetch;

  it('returns the summary with a VRAM estimate and without the tensor list', async () => {
    const summary = await readHeaderSummary({
      url: 'https://storage.test/1',
      format: 'SafeTensor',
      sizeKB: 1,
      fetchImpl: host,
    });
    expect(summary).toMatchObject({ format: 'SafeTensor', tensorCount: 1, precision: 'bf16' });
    expect(summary.vramEstimate).not.toBeNull();
    expect(summary).not.toHaveProperty('tensors');
  });

  it('refuses a header whose summary is too large to store', async () => {
    const big = JSON.stringify({
      [`model.diffusion_model.${'w'.repeat(10_000)}`]: {
        dtype: 'BF16',
        shape: [2, 2],
        data_offsets: [0, 8],
      },
    });
    const file = new Uint8Array(8 + big.length + 8);
    new DataView(file.buffer).setBigUint64(0, BigInt(big.length), true);
    file.set(new TextEncoder().encode(big), 8);
    const bigHost = (async (_url: string, init?: RequestInit) => {
      const [, start, end] = /bytes=(\d+)-(\d+)/.exec(
        String(new Headers(init?.headers).get('Range'))
      )!;
      return new Response(file.slice(Number(start), Number(end) + 1), { status: 206 });
    }) as typeof fetch;

    const failure = await readHeaderSummary({
      url: 'https://storage.test/1',
      format: 'SafeTensor',
      sizeKB: 20,
      fetchImpl: bigHost,
    }).catch((e) => e);
    expect(failure).toEqual(new Error('header summary too large'));
    expect(isTransientTensorReadError(failure)).toBe(false);
  });

  it('treats a host that answers with a page as down, not the file as unreadable', async () => {
    const page = (async () =>
      new Response('<html>maintenance</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;
    const failure = await readHeaderSummary({
      url: 'https://storage.test/1',
      format: 'SafeTensor',
      sizeKB: 1,
      fetchImpl: page,
    }).catch((e) => e);
    expect(isTransientTensorReadError(failure)).toBe(true);
  });
});
