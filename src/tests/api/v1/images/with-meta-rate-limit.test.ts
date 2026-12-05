import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as MeiliClient from '~/server/meilisearch/client';

/**
 * `generationDataRequiresLogin` on `/api/v1/images?withMeta=true`: the field stays part of the API,
 * but while the flag is on each such request is counted against the `images-meta` rate limit (per
 * user when signed in or keyed, per IP otherwise), and a caller over it gets a 429 that no cache
 * keeps. Without `withMeta`, or with the flag off, nothing is counted.
 * Access policy: generationDataRequiresLogin (civitai/civitai#11617)
 */
const {
  mockGetImagesFromFeed,
  mockImageMetaCacheFetch,
  mockGetServerAuthSession,
  mockGetFeatureFlags,
  mockRateLimit,
} = vi.hoisted(() => ({
  mockGetImagesFromFeed: vi.fn(),
  mockImageMetaCacheFetch: vi.fn(),
  mockGetServerAuthSession: vi.fn(),
  mockGetFeatureFlags: vi.fn(),
  mockRateLimit: vi.fn(),
}));

vi.mock('~/server/services/image.service', () => ({
  getAllImages: mockGetImagesFromFeed,
  getImagesFromFeedServiceForRest: mockGetImagesFromFeed,
}));
vi.mock('~/server/services/model.service', () => ({
  getHeldGalleryLevel: async () => undefined,
  getHeldLevelsByPost: async () => new Map(),
  isModelGalleryWithheld: async () => false,
}));
vi.mock('~/server/redis/caches', () => ({ imageMetaCache: { fetch: mockImageMetaCacheFetch } }));
vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockGetServerAuthSession,
}));
vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlags: mockGetFeatureFlags,
  buildFliptContext: vi.fn(),
}));
vi.mock('~/server/utils/public-api-rate-limit', () => ({ checkPublicApiRateLimit: mockRateLimit }));
vi.mock('~/client-utils/edge-url', () => ({
  getEdgeUrl: (url: string) => `https://cf-images.com/${url}`,
}));
vi.mock('~/server/utils/region-blocking', () => ({
  getRegion: vi.fn().mockReturnValue('US'),
  isRegionRestricted: vi.fn().mockReturnValue(false),
}));
vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<typeof MeiliClient>()),
  buildSearchActor: vi.fn().mockReturnValue('mock-actor'),
}));
vi.mock('request-ip', () => ({ default: { getClientIp: () => '127.0.0.1' } }));
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PublicEndpoint: (handler: unknown) => handler,
}));

import handler from '~/pages/api/v1/images/index';

function call(query: Record<string, string>) {
  const req = { method: 'GET', headers: {}, query } as unknown as NextApiRequest;
  const state = { status: 200, body: undefined as unknown, headers: {} as Record<string, string> };
  const res = {
    headersSent: false,
    setHeader(name: string, value: string) {
      state.headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader: (name: string) => state.headers[name.toLowerCase()],
    status(code: number) {
      state.status = code;
      return res;
    },
    json(body: unknown) {
      state.body = body;
      return res;
    },
    end: () => res,
  } as unknown as NextApiResponse;
  return { req, res, state };
}

const META = { prompt: 'a lighthouse at dusk', seed: 42 };

beforeEach(() => {
  vi.clearAllMocks();
  mockGetServerAuthSession.mockResolvedValue(null);
  mockGetImagesFromFeed.mockResolvedValue({
    items: [{ id: 100, url: 'u', nsfwLevel: 1, type: 'image', user: { username: 'a' } }],
    nextCursor: undefined,
  });
  mockImageMetaCacheFetch.mockResolvedValue({ 100: { id: 100, meta: META } });
  mockRateLimit.mockResolvedValue({ allowed: true });
});

const flags = (on: boolean) =>
  mockGetFeatureFlags.mockReturnValue({
    datapacketRead: false,
    ...(on ? { generationDataRequiresLogin: true } : {}),
  });

describe('/api/v1/images?withMeta=true and generationDataRequiresLogin', () => {
  it.each([
    ['signed out, per IP', null, undefined],
    ['signed in, per user', { user: { id: 9 } }, 9],
  ])('ON (%s): the request is counted against images-meta', async (_l, session, userId) => {
    flags(true);
    mockGetServerAuthSession.mockResolvedValue(session);
    const { req, res, state } = call({ limit: '10', withMeta: 'true' });
    await handler(req, res);
    expect(mockRateLimit).toHaveBeenCalledTimes(1);
    expect(mockRateLimit).toHaveBeenCalledWith({ req, family: 'images-meta', userId });
    expect(state.status).toBe(200);
    expect((state.body as { items: { meta: unknown }[] }).items[0].meta).toEqual(META);
  });

  it('ON, over the limit: 429, Retry-After, no-store, and nothing is read', async () => {
    flags(true);
    mockRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 17 });
    const { req, res, state } = call({ limit: '10', withMeta: 'true' });
    await handler(req, res);
    expect(state.status).toBe(429);
    expect(state.headers['retry-after']).toBe('17');
    expect(state.headers['cache-control']).toBe('no-store');
    expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
    expect(mockImageMetaCacheFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['OFF, withMeta', false, { limit: '10', withMeta: 'true' }],
    ['ON, without withMeta', true, { limit: '10' }],
  ])('%s: nothing is counted', async (_l, on, query) => {
    flags(on);
    const { req, res, state } = call(query);
    await handler(req, res);
    expect(mockRateLimit).not.toHaveBeenCalled();
    expect(state.status).toBe(200);
  });
});
