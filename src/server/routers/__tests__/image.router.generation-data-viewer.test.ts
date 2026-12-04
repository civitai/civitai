import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import type * as ImageService from '~/server/services/image.service';

/**
 * `getImageGenerationData` decides visibility from the viewer it is given, so the procedure has to
 * pass the session's viewer. Without it every caller is treated as signed out: owners and
 * moderators lose generation data for their own unpublished or held images.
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

// Sentinels, so the test sees the request's own objects reach the service, not look-alikes.
const features = { canViewNsfw: true };
const req = { headers: {} };
const cache = { edgeTTL: 0 };

function callerFor(
  user: { id: number; isModerator?: boolean } | undefined,
  flags: Record<string, boolean> = features
) {
  return imageRouter.createCaller({
    user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    apiKeyId: null,
    req,
    res: { setHeader: () => undefined },
    cache,
    features: flags,
    track: { action: vi.fn(() => Promise.resolve(true)) },
  } as never);
}

beforeEach(() => {
  mockGetImageGenerationData.mockReset().mockResolvedValue({ meta: undefined });
});

describe('image.getGenerationData viewer', () => {
  const viewerOf = () => {
    const [args] = mockGetImageGenerationData.mock.calls[0] as [
      { id: number; viewer: { user?: unknown; features?: unknown; req?: unknown; cache?: unknown } }
    ];
    return args;
  };

  it('passes the request context as the viewer', async () => {
    await callerFor({ id: 7 }).getGenerationData({ id: 3 });
    const { id, viewer } = viewerOf();
    expect(id).toBe(3);
    expect(viewer.user).toEqual({ id: 7 });
    expect(viewer.features).toBe(features);
    expect(viewer.req).toBe(req);
    expect(viewer.cache).toBe(cache);
    expect(mockGetImageGenerationData).toHaveBeenCalledTimes(1);
  });

  it('passes the moderator flag', async () => {
    await callerFor({ id: 7, isModerator: true }).getGenerationData({ id: 3 });
    expect(viewerOf().viewer.user).toEqual({ id: 7, isModerator: true });
  });

  it('takes the viewer from the session, never from the input', async () => {
    await callerFor({ id: 7 }).getGenerationData({
      id: 3,
      userId: 999,
      isModerator: true,
      viewer: { user: { id: 999, isModerator: true } },
    } as never);
    expect(Object.keys(viewerOf())).toEqual(['id', 'viewer']);
    expect(viewerOf().viewer.user).toEqual({ id: 7 });
  });

  it('passes no user when signed out', async () => {
    await callerFor(undefined).getGenerationData({ id: 3 });
    expect(viewerOf().viewer.user).toBeUndefined();
  });
});

// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('image.getGenerationData with generationDataRequiresLogin', () => {
  const ON = { canViewNsfw: true, generationDataRequiresLogin: true };
  const data = { meta: { prompt: 'a lighthouse at dusk' }, resources: [] };

  it('ON, signed out: UNAUTHORIZED, without reading the data', async () => {
    await expect(callerFor(undefined, ON).getGenerationData({ id: 3 })).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    expect(mockGetImageGenerationData).not.toHaveBeenCalled();
  });

  it('OFF, signed out: served', async () => {
    mockGetImageGenerationData.mockResolvedValueOnce(data);
    await expect(callerFor(undefined).getGenerationData({ id: 3 })).resolves.toEqual(data);
    expect(mockGetImageGenerationData).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['ON', ON],
    ['OFF', features],
  ])('%s, signed in: served', async (_label, flags) => {
    mockGetImageGenerationData.mockResolvedValueOnce(data);
    await expect(callerFor({ id: 7 }, flags).getGenerationData({ id: 3 })).resolves.toEqual(data);
    expect(mockGetImageGenerationData).toHaveBeenCalledTimes(1);
  });
});

// `image.getPublicProcessData` and `image.getDetail` under the same flag.
const PUBLIC_ON = { canViewNsfw: true, generationDataRequiresLogin: true };
const PUBLIC_OFF = { canViewNsfw: true };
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

// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('image.getPublicProcessData', () => {
  beforeEach(() => {
    mockGetImageGenerationData.mockReset().mockResolvedValue(FULL);
  });

  it.each([
    ['ON, signed out', undefined, PUBLIC_ON],
    ['OFF, signed out', undefined, PUBLIC_OFF],
    ['ON, signed in', { id: 7 }, PUBLIC_ON],
  ] as const)('%s: exactly the public fields', async (_label, user, flags) => {
    const data = await callerFor(user, flags).getPublicProcessData({ id: 3 });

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
    await callerFor(undefined, PUBLIC_ON).getPublicProcessData({ id: 3 });

    const [{ id, viewer }] = mockGetImageGenerationData.mock.calls[0] as [
      { id: number; viewer: { user?: unknown; req?: unknown; features?: unknown } }
    ];
    expect(id).toBe(3);
    expect(viewer.user).toBeUndefined();
    expect(viewer.req).toBe(req);
    expect(viewer.features).toBe(PUBLIC_ON);
  });

  it('refuses whatever the full read refuses (an image the viewer may not see)', async () => {
    mockGetImageGenerationData.mockRejectedValueOnce(new TRPCError({ code: 'NOT_FOUND' }));

    await expect(
      callerFor(undefined, PUBLIC_ON).getPublicProcessData({ id: 3 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('no external source stays absent', async () => {
    mockGetImageGenerationData.mockResolvedValueOnce({ ...FULL, external: undefined });

    const data = await callerFor(undefined, PUBLIC_ON).getPublicProcessData({ id: 3 });
    expect(data.external).toBeUndefined();
  });

  it('the gated read is still refused for the same viewer', async () => {
    await expect(
      callerFor(undefined, PUBLIC_ON).getGenerationData({ id: 3 })
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });
});

// `image.getDetail`: the resources used are generation data; the tags are not.
// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('image.getDetail with generationDataRequiresLogin', () => {
  const DETAIL = {
    resources: [{ id: 9, modelVersion: { id: 9, name: 'v1' }, detected: false }],
    tags: [{ automated: false, tag: { id: 1, name: 'cat', isCategory: false } }],
  };
  beforeEach(() => {
    mockGetImageDetail.mockReset().mockResolvedValue(DETAIL);
  });

  it('ON, signed out: tags only', async () => {
    const detail = await callerFor(undefined, PUBLIC_ON).getDetail({ id: 3 });
    expect(Object.keys(detail).sort()).toEqual(['tags']);
    expect(detail).toEqual({ tags: DETAIL.tags });
  });

  it.each([
    ['OFF, signed out', undefined, PUBLIC_OFF],
    ['ON, signed in', { id: 7 }, PUBLIC_ON],
  ] as const)('%s: unchanged', async (_l, user, flags) => {
    await expect(callerFor(user, flags).getDetail({ id: 3 })).resolves.toEqual(DETAIL);
  });
});
