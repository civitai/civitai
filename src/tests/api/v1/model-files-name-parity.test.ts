import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';
import { resolveModelFileName } from '~/utils/model-file-naming';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

void loggingMock;
void redisMock;

const { mockGetModelsWithVersions, mockGetVaeFiles, mockGetImages, mockGetPaidAccess } = vi.hoisted(
  () => ({
    mockGetModelsWithVersions: vi.fn(),
    mockGetVaeFiles: vi.fn(),
    mockGetImages: vi.fn(),
    mockGetPaidAccess: vi.fn(),
  })
);

vi.mock('~/server/services/model.service', () => ({
  getModelsWithVersions: mockGetModelsWithVersions,
  getVaeFiles: mockGetVaeFiles,
  holdShowcaseImages: async (byVersion: unknown) => byVersion,
}));
vi.mock('~/server/services/model-version.service', () => ({
  publicModelResponseKey: (id: number, browsingLevel: number) =>
    `packed:caches:public-model-response:${id}:${browsingLevel}`,
}));
vi.mock('~/server/services/image.service', () => ({ getImagesForModelVersion: mockGetImages }));
vi.mock('~/server/services/paid-access.service', () => ({
  getPaidAccess: mockGetPaidAccess,
  toPublicPaidAccessDto: () => null,
  bustModelSaleCache: vi.fn(),
}));
vi.mock('~/server/services/creator-program.service', () => ({
  hasValidCreatorMembershipCached: async () => false,
}));
// Real naming helper on purpose: the sibling route tests stub getDownloadFilename, which is
// exactly what hides a route handing it a file with `metadata` already destructured off.
vi.mock('~/server/services/file.service', async () => {
  const { resolveModelFileName } = await import('~/utils/model-file-naming');
  return { getDownloadFilename: resolveModelFileName };
});
vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  fetchThroughCache: vi.fn(),
}));
vi.mock('~/server/middleware/block-scope.middleware', () => ({
  withBlockScope: (handler: any) => (req: any, res: any) => handler(req, res),
}));
vi.mock('~/server/utils/endpoint-helpers', () => ({
  PublicEndpoint: (handler: any) => (req: any, res: any) => handler(req, res),
  MixedAuthEndpoint: (handler: any) => handler,
  handleEndpointError: (res: any, e: any) => res.status(500).json({ error: String(e) }),
}));
vi.mock('~/server/utils/region-blocking', () => ({
  getRegion: () => 'US',
  isRegionRestricted: () => false,
}));
vi.mock('~/client-utils/edge-url', () => ({ getEdgeUrl: (url: string) => url }));
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  getModelVersionPrivacyRow: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/training-data-restricted.service', () => ({
  trainingDataListing: async () => () => true,
}));
vi.mock('~/server/utils/url-helpers', () => ({ getBaseUrl: () => 'https://civitai.com' }));

const MODEL = { id: 7, name: 'Qwen Image', type: 'Checkpoint', mode: null };
const VERSION_ID = 4242;

const FILES = [
  {
    id: 11,
    modelVersionId: VERSION_ID,
    type: 'Model',
    visibility: 'Public',
    sizeKB: 1111,
    url: 's3://a',
    name: 'qwen_image.safetensors',
    overrideName: null,
    hashes: [{ type: 'SHA256', hash: 'aaaa1111' }],
    metadata: { format: 'SafeTensor', size: 'full', fp: 'bf16' },
  },
  {
    id: 12,
    modelVersionId: VERSION_ID,
    type: 'Model',
    visibility: 'Public',
    sizeKB: 2222,
    url: 's3://b',
    name: 'qwen_image.safetensors',
    overrideName: null,
    hashes: [{ type: 'SHA256', hash: 'bbbb2222' }],
    metadata: { format: 'SafeTensor', size: 'full', fp: 'fp8' },
  },
  {
    id: 13,
    modelVersionId: VERSION_ID,
    type: 'Model',
    visibility: 'Public',
    sizeKB: 3333,
    url: 's3://c',
    name: 'qwen_image_small.safetensors',
    overrideName: 'creator-picked.safetensors',
    hashes: [{ type: 'SHA256', hash: 'cccc3333' }],
    metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
  },
];

const EXPECTED_NAMES = FILES.map((file) =>
  resolveModelFileName({
    model: MODEL as any,
    modelVersion: { name: 'v1' },
    file,
    versionFiles: FILES,
  })
);

async function namesFromModelVersionsById() {
  const mod = await import('~/pages/api/v1/model-versions/[id]');
  const body = await mod.prepareModelVersionResponse(
    {
      id: VERSION_ID,
      modelId: MODEL.id,
      name: 'v1',
      baseModel: 'SD 1.5',
      status: 'Published',
      nsfwLevel: 1,
      licensingFee: null,
      files: FILES.map((f) => ({ ...f })),
      metrics: [{ downloadCount: 5, thumbsUpCount: 2 }],
      model: { ...MODEL, nsfw: false, poi: false },
    } as any,
    new URL('https://civitai.com'),
    [],
    null
  );
  return body!.files as any[];
}

const byId = (files: any[]) => [...files].sort((a, b) => a.id - b.id);

describe('v1 files[].name — by-id routes name the file from its metadata', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetModelsWithVersions.mockImplementation(async () => ({
      items: [
        {
          ...MODEL,
          tagsOnModels: [],
          user: { username: 'creator', image: null, profilePicture: null },
          modelVersions: [
            {
              id: VERSION_ID,
              name: 'v1',
              status: 'Published',
              files: FILES.map((f) => ({ ...f })),
              images: [],
            },
          ],
        },
      ],
    }));
    mockGetVaeFiles.mockResolvedValue([]);
    mockGetImages.mockResolvedValue([]);
    mockGetPaidAccess.mockResolvedValue({});
  });

  it('the fixture itself tells the two Model files apart by precision, not by id', () => {
    expect(EXPECTED_NAMES[0]).toMatch(/_full_bf16\.safetensors$/);
    expect(EXPECTED_NAMES[1]).toMatch(/_full_fp8\.safetensors$/);
    expect(EXPECTED_NAMES[2]).toBe('creator-picked.safetensors');
  });

  it('GET /api/v1/model-versions/:id (and by-hash, which shares the builder)', async () => {
    const files = byId(await namesFromModelVersionsById());
    expect(files.map((f) => f.name)).toEqual(EXPECTED_NAMES);
    for (const file of files) expect(file.name).not.toMatch(/_1[123]\.safetensors$/);
  });

  // `/api/v1/models/:id` was held to this same naming here until its Node implementation was deleted
  // (the Go feed service names the files now: apps/feed-go internal/v1models file naming and its
  // golden fixtures). What stays is this route's own shape.
  it('keeps overrideName on the public files[] shape (by-hash shares this builder)', async () => {
    const b = byId(await namesFromModelVersionsById());
    const overrides = FILES.map((f) => f.overrideName);
    expect(b.map((f) => f.overrideName)).toEqual(overrides);
  });
});
