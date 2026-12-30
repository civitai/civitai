import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TensorMetadataService from '~/server/services/tensor-metadata.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/**
 * Regression test for CU 868khnkuc: the 1-year `immutable` Cache-Control was set BEFORE the
 * upstream byte-range fetch, so a transient 422 inherited it and Cloudflare froze the error at
 * the edge for a year (207K byte-range errors / 14d, each poisoning that file's Tensors panel).
 * Only 200 responses may carry the public header; every error path must stay no-store.
 */

const PUBLIC = 'public, max-age=3600, s-maxage=86400';
const NO_STORE = 'private, no-store';
const SIGNED_IN = 'private, max-age=86400';

const { mockGetFileForModelVersion, mockGetFullTensorAnalysisCached } = vi.hoisted(() => ({
  mockGetFileForModelVersion: vi.fn(),
  mockGetFullTensorAnalysisCached: vi.fn(),
}));
const mockFindUnique = dbMock.dbRead.modelFile.findUnique;

let sessionUser: { id: number } | undefined;
beforeEach(() => {
  sessionUser = undefined;
});
vi.mock('~/server/utils/endpoint-helpers', () => ({
  MixedAuthEndpoint: (handler: any) => (req: any, res: any) => handler(req, res, sessionUser),
}));

vi.mock('~/server/services/file.service', () => ({
  getFileForModelVersion: (...args: any[]) => mockGetFileForModelVersion(...args),
}));

vi.mock('~/server/services/tensor-metadata.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TensorMetadataService>()),
  getFullTensorAnalysisCached: (...args: any[]) => mockGetFullTensorAnalysisCached(...args),
}));

// The full cache is pass-through here, so every parse reaches mockGetFullTensorAnalysisCached.
vi.mock('~/server/utils/cache-helpers', () => ({
  fetchThroughCache: (_key: string, fetcher: () => Promise<unknown>) => fetcher(),
}));

const analysis = {
  format: 'SafeTensor',
  tensorCount: 1,
  totalTensorBytes: 8,
  dtypeCounts: [{ dtype: 'F16', tensors: 1, bytes: 8 }],
  largestTensor: null,
  vramEstimate: null,
  tensors: [{ name: 'weight', shape: [2, 2], dtype: 'F16', sizeBytes: 8 }],
};

let handler: (req: NextApiRequest, res: NextApiResponse) => Promise<void> | void;

beforeAll(async () => {
  const mod = await import('~/pages/api/v1/model-files/[id]/tensor-metadata');
  handler = mod.default as any;
}, 120000);

function fakeRes() {
  const headers: Record<string, string> = {};
  const res: any = {
    setHeader(key: string, value: string) {
      headers[key.toLowerCase()] = value;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    _getHeader: (key: string) => headers[key.toLowerCase()],
  };
  return res as NextApiResponse & {
    statusCode?: number;
    body?: any;
    _getHeader: (key: string) => string | undefined;
  };
}

async function invoke(query: Record<string, unknown>, req: Record<string, unknown> = {}) {
  const res = fakeRes();
  await handler({ method: 'GET', query, ...req } as unknown as NextApiRequest, res);
  return res;
}

describe('/api/v1/model-files/[id]/tensor-metadata cache headers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindUnique.mockResolvedValue({
      id: 3057178,
      modelVersionId: 3176604,
      name: 'moody-cutie-mix.safetensors',
      type: 'Model',
      sizeKB: 24_000_000,
      metadata: { format: 'SafeTensor' },
      modelVersion: { model: { type: 'Checkpoint' } },
    });
    mockGetFileForModelVersion.mockResolvedValue({
      status: 'success',
      url: 'https://delivery.example/file.safetensors',
    });
    mockGetFullTensorAnalysisCached.mockResolvedValue(analysis);
  });

  it('caches a successful full analysis at the edge', async () => {
    const res = await invoke({ id: '3057178' });

    expect(res.statusCode).toBe(200);
    expect(res._getHeader('Cache-Control')).toBe(PUBLIC);
  });

  it('names the precision of a summary cached without one', async () => {
    const res = await invoke({ id: '3057178', summaryOnly: 'true' });
    expect(res.body.precision).toBe('fp16');
  });

  it('caches a successful summary at the edge', async () => {
    const res = await invoke({ id: '3057178', summaryOnly: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body).not.toHaveProperty('tensors');
    expect(res._getHeader('Cache-Control')).toBe(PUBLIC);
  });

  it.each([
    ['full analysis', {}],
    ['summary', { summaryOnly: 'true' }],
  ])("caches a signed-in caller's %s per browser", async (_label, extra) => {
    sessionUser = { id: 42 };
    const res = await invoke({ id: '3057178', ...extra });

    expect(res.statusCode).toBe(200);
    expect(res._getHeader('Cache-Control')).toBe(SIGNED_IN);
  });

  it("caches an API key caller's answer per browser, with no cookie session", async () => {
    sessionUser = { id: 42 };
    const res = await invoke(
      { id: '3057178' },
      {
        headers: { authorization: 'Bearer key' },
        context: { apiKeyId: 7, tokenScope: TokenScope.Full },
      }
    );

    expect(res.statusCode).toBe(200);
    expect(res._getHeader('Cache-Control')).toBe(SIGNED_IN);
  });

  it('does NOT cache the 422 when the upstream byte-range fetch fails', async () => {
    mockGetFullTensorAnalysisCached.mockRejectedValue(
      new Error('Model host does not support byte-range requests')
    );

    const res = await invoke({ id: '3057178' });

    expect(res.statusCode).toBe(422);
    expect(res._getHeader('Cache-Control')).toBe(NO_STORE);
  });

  it('does NOT cache the 422 on the summaryOnly path either', async () => {
    mockGetFullTensorAnalysisCached.mockRejectedValue(
      new Error('Model host does not support byte-range requests')
    );

    const res = await invoke({ id: '3057178', summaryOnly: 'true' });

    expect(res.statusCode).toBe(422);
    expect(res._getHeader('Cache-Control')).toBe(NO_STORE);
  });

  it('ignores the cache-busting version param the client sends', async () => {
    const res = await invoke({ id: '3057178', summaryOnly: 'true', v: '2' });

    expect(res.statusCode).toBe(200);
    expect(res._getHeader('Cache-Control')).toBe(PUBLIC);
  });

  it('does not cache the access-denied response', async () => {
    mockGetFileForModelVersion.mockResolvedValue({ status: 'no-access' });

    const res = await invoke({ id: '3057178' });

    expect(res.statusCode).toBe(403);
    expect(res._getHeader('Cache-Control')).toBe(NO_STORE);
  });
});

describe('/api/v1/model-files/[id]/tensor-metadata summary stored on the file', () => {
  const summary = {
    format: 'SafeTensor',
    tensorCount: 1,
    totalTensorBytes: 8,
    dtypeCounts: [{ dtype: 'F16', count: 1, bytes: 8 }],
    largestTensor: { name: 'weight', shape: [2, 2], dtype: 'F16', sizeBytes: 8 },
    vramEstimate: null,
    precision: 'fp16',
  };

  const fileRow = (tensorSummary: unknown) => ({
    id: 3057178,
    modelVersionId: 3176604,
    name: 'moody-cutie-mix.safetensors',
    type: 'Model',
    sizeKB: 24_000_000,
    metadata: { format: 'SafeTensor' },
    tensorSummary,
    modelVersion: { model: { type: 'Checkpoint' } },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetFileForModelVersion.mockResolvedValue({
      status: 'success',
      url: 'https://delivery.example/file.safetensors',
    });
    mockGetFullTensorAnalysisCached.mockResolvedValue({
      ...summary,
      tensors: [summary.largestTensor],
    });
  });

  it('answers from the stored summary without parsing the header', async () => {
    mockFindUnique.mockResolvedValue(fileRow({ ...summary, version: 1 }));

    const res = await invoke({ id: '3057178', summaryOnly: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(summary);
    expect(mockGetFullTensorAnalysisCached).not.toHaveBeenCalled();
  });

  it('still serves the full analysis, with every tensor, to the expanded panel', async () => {
    mockFindUnique.mockResolvedValue(fileRow({ ...summary, version: 1 }));

    const res = await invoke({ id: '3057178' });

    expect(res.statusCode).toBe(200);
    expect(res.body.tensors).toEqual([summary.largestTensor]);
    expect(mockGetFullTensorAnalysisCached).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['still a checkpoint weight file', 'Checkpoint', { gb: 12 }],
    ['since moved to a type with no estimate', 'LORA', null],
  ])('serves the stored VRAM estimate only for a file %s', async (_case, modelType, expected) => {
    mockFindUnique.mockResolvedValue({
      ...fileRow({ ...summary, vramEstimate: { gb: 12 }, version: 1 }),
      modelVersion: { model: { type: modelType } },
    });

    const res = await invoke({ id: '3057178', summaryOnly: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body.vramEstimate).toEqual(expected);
  });

  it.each([
    ['no stored summary', null],
    ['a summary from another version', { tensorCount: 99, version: 0 }],
    [
      'a file waiting to be read again',
      { error: 'range: 503', retryable: true, attempts: 1, retryAt: '2026-12-01', version: 1 },
    ],
    ['a host that failed every retry', { error: 'range: 503', hostFailed: true, version: 1 }],
  ])('parses the header when the file has %s', async (_case, stored) => {
    mockFindUnique.mockResolvedValue(fileRow(stored));

    const res = await invoke({ id: '3057178', summaryOnly: 'true' });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual(summary);
    expect(mockGetFullTensorAnalysisCached).toHaveBeenCalledTimes(1);
  });

  it.each([['true'], [undefined]])(
    'answers 422 without reading a file the fill job found unreadable (summaryOnly=%s)',
    async (summaryOnly) => {
      mockFindUnique.mockResolvedValue(fileRow({ error: 'header does not parse', version: 1 }));

      const res = await invoke({ id: '3057178', ...(summaryOnly ? { summaryOnly } : {}) });

      expect(res.statusCode).toBe(422);
      expect(res._getHeader('Cache-Control')).toBe(NO_STORE);
      expect(mockGetFullTensorAnalysisCached).not.toHaveBeenCalled();
    }
  );
});
