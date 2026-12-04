import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ImageService from '~/server/services/image.service';

/**
 * `image.getPublicProcessData`: the tools, techniques, external source and remix sources of an
 * image, for every viewer, including a signed-out one while `generationDataRequiresLogin` is on.
 *
 * The key sets are pinned exactly, so a field added to the full read, or to this one, fails here
 * until someone decides it may be shown to signed-out viewers. The full read is answered with every
 * field it has, so a projection that passed it through would fail.
 */

const { mockGetImageGenerationData, mockGetImageDetail } = vi.hoisted(() => ({
  mockGetImageGenerationData: vi.fn(),
  mockGetImageDetail: vi.fn(),
}));

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getImageGenerationData: (...args: unknown[]) => mockGetImageGenerationData(...args),
  getImageDetail: (...args: unknown[]) => mockGetImageDetail(...args),
}));

import { imageRouter } from '../image.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const ON = { canViewNsfw: true, generationDataRequiresLogin: true };
const OFF = { canViewNsfw: true };
const req = { headers: {} };

function callerFor(user: { id: number } | undefined, features: Record<string, boolean>) {
  return imageRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req,
    res: { setHeader: () => undefined },
    cache: { edgeTTL: 0 },
    features,
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

const tool = { id: 1, name: 'Upscaler', priority: 1, notes: 'used for the final pass' };
const technique = { id: 2, name: 'Inpainting', notes: null };
// Every field the full read returns, each with a value, so a leak cannot hide behind `undefined`.
const FULL = {
  type: 'image',
  onSite: true,
  process: 'txt2img',
  meta: { prompt: 'a lighthouse at dusk', negativePrompt: 'blurry', seed: 42, steps: 30 },
  displayKeys: ['seed', 'steps'],
  resources: [{ modelVersionId: 9, modelName: 'Some model' }],
  tools: [tool],
  techniques: [technique],
  external: {
    source: { name: 'Studio', homepage: 'https://example.org/' },
    referenceUrl: 'https://example.org/ref',
    createUrl: 'https://example.org/create',
    details: { sampler: 'euler', cfg: 7 },
  },
  canRemix: true,
  remixOfId: 77,
  remixOfIds: [55],
};

beforeEach(() => {
  mockGetImageGenerationData.mockReset().mockResolvedValue(FULL);
});

describe('image.getPublicProcessData', () => {
  it.each([
    ['ON, signed out', undefined, ON],
    ['OFF, signed out', undefined, OFF],
    ['ON, signed in', { id: 7 }, ON],
  ] as const)('%s: exactly the public fields', async (_label, user, features) => {
    const data = await callerFor(user, features).getPublicProcessData({ id: 3 });

    expect(Object.keys(data).sort()).toEqual(['external', 'remixOfIds', 'techniques', 'tools']);
    expect(Object.keys(data.external ?? {}).sort()).toEqual([
      'createUrl',
      'referenceUrl',
      'source',
    ]);
    expect(data).toEqual({
      tools: [tool],
      techniques: [technique],
      external: {
        source: { name: 'Studio', homepage: 'https://example.org/' },
        referenceUrl: 'https://example.org/ref',
        createUrl: 'https://example.org/create',
      },
      remixOfIds: [55],
    });
    expect(JSON.stringify(data)).not.toContain('lighthouse');
  });

  it('reads the full data for the request viewer, so its visibility rules apply', async () => {
    await callerFor(undefined, ON).getPublicProcessData({ id: 3 });

    const [{ id, viewer }] = mockGetImageGenerationData.mock.calls[0] as [
      { id: number; viewer: { user?: unknown; req?: unknown; features?: unknown } }
    ];
    expect(id).toBe(3);
    expect(viewer.user).toBeUndefined();
    expect(viewer.req).toBe(req);
    expect(viewer.features).toBe(ON);
  });

  it('refuses whatever the full read refuses (an image the viewer may not see)', async () => {
    const refused = Object.assign(new Error('not found'), { code: 'NOT_FOUND' });
    mockGetImageGenerationData.mockRejectedValueOnce(refused);

    await expect(callerFor(undefined, ON).getPublicProcessData({ id: 3 })).rejects.toThrow();
  });

  it('no external source stays absent', async () => {
    mockGetImageGenerationData.mockResolvedValueOnce({ ...FULL, external: undefined });

    const data = await callerFor(undefined, ON).getPublicProcessData({ id: 3 });
    expect(data.external).toBeUndefined();
  });

  it('the gated read is still refused for the same viewer', async () => {
    await expect(callerFor(undefined, ON).getGenerationData({ id: 3 })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
});

// `image.getDetail`: the resources used are generation data; the tags are not.
describe('image.getDetail with generationDataRequiresLogin', () => {
  const DETAIL = {
    resources: [{ id: 9, modelVersion: { id: 9, name: 'v1' }, detected: false }],
    tags: [{ automated: false, tag: { id: 1, name: 'cat', isCategory: false } }],
  };
  beforeEach(() => {
    mockGetImageDetail.mockReset().mockResolvedValue(DETAIL);
  });

  it('ON, signed out: tags only', async () => {
    const detail = await callerFor(undefined, ON).getDetail({ id: 3 });
    expect(Object.keys(detail).sort()).toEqual(['tags']);
    expect(detail).toEqual({ tags: DETAIL.tags });
  });

  it.each([
    ['OFF, signed out', undefined, OFF],
    ['ON, signed in', { id: 7 }, ON],
  ] as const)('%s: unchanged', async (_l, user, features) => {
    await expect(callerFor(user, features).getDetail({ id: 3 })).resolves.toEqual(DETAIL);
  });
});
