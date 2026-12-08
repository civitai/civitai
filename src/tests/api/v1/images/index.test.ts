import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as MeiliClient from '~/server/meilisearch/client';

// 1. Hoisted mocks for API and Service dependencies
const {
  mockGetAllImages,
  mockGetImagesFromFeed,
  mockImageMetaCacheFetch,
  mockGetServerAuthSession,
  mockGetFeatureFlags,
  mockGetHeldGalleryLevel,
  mockIsWithheld,
} = vi.hoisted(() => ({
  mockGetHeldGalleryLevel: vi.fn(),
  mockIsWithheld: vi.fn(async () => false),
  mockGetAllImages: vi.fn(),
  mockGetImagesFromFeed: vi.fn(),
  mockImageMetaCacheFetch: vi.fn(),
  mockGetServerAuthSession: vi.fn(),
  mockGetFeatureFlags: vi.fn(),
}));

vi.mock('~/server/services/image.service', () => ({
  getAllImages: mockGetAllImages,
  getImagesFromFeedServiceForRest: mockGetImagesFromFeed,
}));

vi.mock('~/server/services/model.service', () => ({
  getHeldGalleryLevel: mockGetHeldGalleryLevel,
  getHeldLevelsByPost: async () => new Map(),
  isModelGalleryWithheld: mockIsWithheld,
}));

vi.mock('~/server/redis/caches', () => ({
  imageMetaCache: {
    fetch: mockImageMetaCacheFetch,
  },
}));

vi.mock('~/server/auth/get-server-auth-session', () => ({
  getServerAuthSession: mockGetServerAuthSession,
}));

vi.mock('~/server/services/feature-flags.service', () => ({
  getFeatureFlags: mockGetFeatureFlags,
  buildFliptContext: vi.fn(),
}));

vi.mock('~/client-utils/edge-url', () => ({
  getEdgeUrl: (url: string) => `https://cf-images.com/${url}`,
}));

vi.mock('~/server/utils/region-blocking', () => ({
  getRegion: vi.fn().mockReturnValue('US'),
  isRegionRestricted: vi.fn().mockReturnValue(false),
}));

// Keep the REAL isTransientMeiliError (+ the error classes it tests against) so
// the handler's 500→503 classification branch runs its production logic; only
// buildSearchActor is stubbed. importOriginal pulls the real module; env/prom
// at its module load are tolerated (no real connection opens in test).
vi.mock('~/server/meilisearch/client', async (importOriginal) => {
  const actual = await importOriginal<typeof MeiliClient>();
  return {
    ...actual,
    buildSearchActor: vi.fn().mockReturnValue('mock-actor'),
  };
});

vi.mock('request-ip', () => ({
  default: { getClientIp: () => '127.0.0.1' },
}));

// Mock PublicEndpoint to be a simple passthrough wrapper.
//
// 🔴 Spread the ORIGINAL. This used to REPLACE the module, which was fine while
// the route hand-rolled its own error envelope and silently became a
// module-resolution failure ("No `handleEndpointError` export is defined") the
// moment it started delegating (civitai#3845 TIER 1) — nine tests failing for a
// reason unrelated to what they assert. `handleEndpointError` is now part of the
// behaviour under test in the catch-path cases below.
vi.mock('~/server/utils/endpoint-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  PublicEndpoint: (handler: any) => handler,
}));

// 2. Import the handler after the mocks are defined
import { TRPCError } from '@trpc/server';
import handler from '~/pages/api/v1/images/index';
import { ImagesFeed } from '../../../../../event-engine-common/feeds';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { prefixCacheKey } from '@civitai/redis';
import { generateETag } from 'next/dist/server/lib/etag';

// 3. Helper to mock NextApiRequest/Response
function createMocks({ query = {} }: { query?: Record<string, string | string[]> }) {
  const req = {
    method: 'GET',
    headers: {},
    query,
  } as unknown as NextApiRequest;

  let statusCode = 200;
  let payload: any = undefined;
  let ended = false;
  const headers: Record<string, string> = {};

  const res = {
    headersSent: false,
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(body: any) {
      payload = body;
      return res;
    },
    end() {
      ended = true;
      return res;
    },
    _getStatusCode: () => statusCode,
    _getJSONData: () => payload,
    _getHeader: (name: string) => headers[name.toLowerCase()],
    _ended: () => ended,
  } as unknown as NextApiResponse & {
    _getStatusCode: () => number;
    _getJSONData: () => any;
    _getHeader: (name: string) => string | undefined;
    _ended: () => boolean;
  };

  return { req, res };
}

// 4. Test Suite
describe('/api/v1/images API Handler', () => {
  const mockImagesResult = {
    items: [
      {
        id: 100,
        url: 'test-uuid',
        hash: 'U36kF+Z#',
        width: 832,
        height: 1216,
        nsfwLevel: 1,
        type: 'image',
        createdAt: new Date('2026-03-04T16:10:46.428Z'),
        postId: 27016856,
        stats: {
          cryCountAllTime: 4,
          laughCountAllTime: 7,
          likeCountAllTime: 154,
          dislikeCountAllTime: 0,
          heartCountAllTime: 47,
          commentCountAllTime: 1,
        },
        user: {
          username: 'forest919',
        },
        baseModel: 'Anima',
        modelVersionIds: [2653283],
        tags: [
          { id: 1, name: 'anime' },
          { id: 2, name: 'portrait' },
        ],
      },
    ],
    nextCursor: 'cursor_val',
  };

  const mockMetaResult = {
    100: {
      id: 100,
      meta: {
        Model: 'anima-preview',
        cfgScale: 4,
        prompt: 'masterpiece, best quality',
      },
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerAuthSession.mockResolvedValue(null);
    mockGetFeatureFlags.mockReturnValue({ datapacketRead: false, canViewNsfw: false });
    mockGetImagesFromFeed.mockResolvedValue(mockImagesResult);
    mockGetAllImages.mockResolvedValue(mockImagesResult);
    mockImageMetaCacheFetch.mockResolvedValue(mockMetaResult);
  });

  describe('a taken-down model', () => {
    afterEach(() => mockIsWithheld.mockReset().mockResolvedValue(false));

    it.each([
      ['?modelId=', { modelId: '5' }],
      ['?modelVersionId=', { modelVersionId: '50' }],
      ['?postId=', { postId: '500' }],
    ])('serves %s no images, searching nothing, to anyone', async (_name, selector) => {
      mockGetServerAuthSession.mockResolvedValue({ user: { id: 1, isModerator: true } });
      mockIsWithheld.mockResolvedValue(true);
      const { req, res } = createMocks({ query: { ...selector, browsingLevel: '31' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().items).toEqual([]);
      expect(mockIsWithheld).toHaveBeenCalledWith(
        expect.objectContaining(
          Object.fromEntries(Object.entries(selector).map(([key, id]) => [key, Number(id)]))
        )
      );
      expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
      expect(mockGetAllImages).not.toHaveBeenCalled();
    });
  });

  describe('a held model or version', () => {
    afterEach(() => mockGetHeldGalleryLevel.mockReset());

    // A modelId request takes the DB path, a version request the feed search: both are checked.
    const searchedLevel = () => {
      const calls = [...mockGetAllImages.mock.calls, ...mockGetImagesFromFeed.mock.calls];
      expect(calls).toHaveLength(1);
      return (calls[0][0] as { browsingLevel?: number }).browsingLevel;
    };

    it.each([
      ['?modelId=', { modelId: '5' }],
      ['?modelVersionId=', { modelVersionId: '50' }],
      ['?postId=', { postId: '500' }],
    ])('serves %s only at the held levels of what is asked for', async (_name, selector) => {
      mockGetHeldGalleryLevel.mockResolvedValue(1);
      const { req, res } = createMocks({ query: { ...selector, browsingLevel: '31' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(mockGetHeldGalleryLevel).toHaveBeenCalledWith(
        expect.objectContaining(
          Object.fromEntries(Object.entries(selector).map(([key, id]) => [key, Number(id)]))
        )
      );
      expect(searchedLevel()).toBe(1);
    });

    it('returns an empty page, searching nothing, when no asked level is held', async () => {
      mockGetHeldGalleryLevel.mockResolvedValue(1);
      const { req, res } = createMocks({ query: { modelVersionId: '50', browsingLevel: '28' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(200);
      expect(res._getJSONData().items).toEqual([]);
      expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
      expect(mockGetAllImages).not.toHaveBeenCalled();
    });

    it('holds a moderator too', async () => {
      mockGetServerAuthSession.mockResolvedValue({ user: { id: 1, isModerator: true } });
      mockGetHeldGalleryLevel.mockResolvedValue(1);
      const { req, res } = createMocks({ query: { modelVersionId: '50', browsingLevel: '31' } });

      await handler(req, res);

      expect(searchedLevel()).toBe(1);
    });

    it('leaves an unheld model at the level asked for', async () => {
      mockGetHeldGalleryLevel.mockResolvedValue(undefined);
      const { req, res } = createMocks({ query: { modelId: '5', browsingLevel: '31' } });

      await handler(req, res);

      expect(searchedLevel()).toBe(31);
    });
  });

  it('should return meta: null by default (when withMeta is false) and NOT fetch from cache', async () => {
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toBeNull();
    expect(mockImageMetaCacheFetch).not.toHaveBeenCalled();

    // Verify search service call had withMeta = false to prevent search index filtering
    expect(mockGetImagesFromFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        withMeta: false,
      }),
      expect.anything()
    );
  });

  it('should omit tags by default (when withTags is false)', async () => {
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].tags).toBeUndefined();
    expect(mockGetImagesFromFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.not.arrayContaining(['tags']),
      }),
      expect.anything()
    );
  });

  it('should return tags when withTags=true', async () => {
    const { req, res } = createMocks({ query: { limit: '10', withTags: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].tags).toEqual([
      { id: 1, name: 'anime' },
      { id: 2, name: 'portrait' },
    ]);
    expect(mockGetImagesFromFeed).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.arrayContaining(['tags']),
      }),
      expect.anything()
    );
  });

  it('should return tags with withTags=true on legacy path', async () => {
    const { req, res } = createMocks({ query: { imageId: '100', withTags: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].tags).toEqual([
      { id: 1, name: 'anime' },
      { id: 2, name: 'portrait' },
    ]);
    expect(mockGetAllImages).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.arrayContaining(['tags']),
      })
    );
  });

  it('should return flat shape by default when withMeta=true on default search/feed query path', async () => {
    const { req, res } = createMocks({ query: { limit: '10', withMeta: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toEqual({
      Model: 'anima-preview',
      cfgScale: 4,
      prompt: 'masterpiece, best quality',
    });
    expect(mockGetImagesFromFeed).toHaveBeenCalled();
  });

  it('should return nested wrapper shape by default when withMeta=true on legacy query path (e.g. imageId)', async () => {
    const { req, res } = createMocks({ query: { imageId: '100', withMeta: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toEqual({
      id: 100,
      meta: {
        Model: 'anima-preview',
        cfgScale: 4,
        prompt: 'masterpiece, best quality',
      },
    });
    expect(mockGetAllImages).toHaveBeenCalled();
  });

  it('should return nested shape when flatMeta=false is explicitly passed, regardless of path', async () => {
    const { req, res } = createMocks({
      query: { limit: '10', withMeta: 'true', flatMeta: 'false' },
    });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toEqual({
      id: 100,
      meta: {
        Model: 'anima-preview',
        cfgScale: 4,
        prompt: 'masterpiece, best quality',
      },
    });
  });

  it('should return flat shape when flatMeta=true is explicitly passed, regardless of path', async () => {
    const { req, res } = createMocks({
      query: { imageId: '100', withMeta: 'true', flatMeta: 'true' },
    });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toEqual({
      Model: 'anima-preview',
      cfgScale: 4,
      prompt: 'masterpiece, best quality',
    });
  });

  it('should return consistent nested wrapper for data-less images (meta: null, not bare null)', async () => {
    // Image has no meta in cache — the wrapper shape must still be emitted, not bare null
    mockImageMetaCacheFetch.mockResolvedValue({ 100: { id: 100, meta: undefined } });
    const { req, res } = createMocks({
      query: { imageId: '100', withMeta: 'true', flatMeta: 'false' },
    });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    // Must be the wrapper shape, not bare null
    expect(data.items[0].meta).toEqual({ id: 100, meta: null });
  });

  it('should return null (not a wrapper) for data-less images in flat mode', async () => {
    mockImageMetaCacheFetch.mockResolvedValue({ 100: { id: 100, meta: undefined } });
    const { req, res } = createMocks({
      query: { limit: '10', withMeta: 'true', flatMeta: 'true' },
    });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].meta).toBeNull();
  });

  it('should pass withMeta:false to getAllImages on legacy path regardless of query param', async () => {
    const { req, res } = createMocks({ query: { imageId: '100', withMeta: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(mockGetAllImages).toHaveBeenCalledWith(expect.objectContaining({ withMeta: false }));
  });

  it('should return empty tags array when image has no tags', async () => {
    mockGetImagesFromFeed.mockResolvedValue({
      ...mockImagesResult,
      items: [{ ...mockImagesResult.items[0], tags: [] }],
    });
    const { req, res } = createMocks({ query: { limit: '10', withTags: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].tags).toEqual([]);
  });

  it('should return empty tags array when image tags field is absent', async () => {
    const { tags: _, ...itemWithoutTags } = mockImagesResult.items[0];
    mockGetImagesFromFeed.mockResolvedValue({
      ...mockImagesResult,
      items: [itemWithoutTags],
    });
    const { req, res } = createMocks({ query: { limit: '10', withTags: 'true' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    const data = res._getJSONData();
    expect(data.items[0].tags).toEqual([]);
  });
});

// ─── Transient upstream → retryable 503 (500→503 reclassification) ───────────
//
// The dominant remaining HTTP-500 source on this endpoint is the heavy per-user
// feed (sort=Most Reactions & period=Year & withMeta=true) hitting a slow /
// shed Meili backend. The feed library's inner meilisearch-js (0.33) calls
// throw the SDK's OWN error types (MeiliSearchCommunicationError with
// statusCode=408/503, MeiliSearchApiError with httpStatus, MeiliSearchTimeOutError)
// — NOT TRPCErrors — so they were defaulting to a hard 500 with a bare
// {"error":"Request Timeout"} / {"error":"Service Unavailable"} body. The
// handler now classifies these (via isTransientMeiliError) as a retryable 503
// with Cache-Control: no-store + Retry-After. A genuine app error / NOT_FOUND
// must still map to its real status — NOT be masked as 503.
describe('/api/v1/images transient-upstream 503 reclassification', () => {
  // Faithful meilisearch-js 0.33 error shapes (see client.ts isTransientMeiliError).
  const makeCommunicationError = (statusCode: number) => {
    const e = new Error(statusCode === 408 ? 'Request Timeout' : 'Service Unavailable') as Error & {
      name: string;
      statusCode: number;
    };
    e.name = 'MeiliSearchCommunicationError';
    e.statusCode = statusCode;
    return e;
  };
  const makeApiError = (httpStatus: number) => {
    const e = new Error('meilisearch upstream error') as Error & {
      name: string;
      httpStatus: number;
    };
    e.name = 'MeiliSearchApiError';
    e.httpStatus = httpStatus;
    return e;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerAuthSession.mockResolvedValue(null);
    mockGetFeatureFlags.mockReturnValue({ datapacketRead: false, canViewNsfw: false });
    mockImageMetaCacheFetch.mockResolvedValue({});
  });

  it.each([408, 429, 502, 503, 504])(
    'maps a MeiliSearchCommunicationError(statusCode=%i) to a retryable 503 (no-store + Retry-After)',
    async (status) => {
      mockGetImagesFromFeed.mockRejectedValue(makeCommunicationError(status));
      const { req, res } = createMocks({ query: { limit: '10' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(503);
      expect(res._getJSONData()).toEqual({
        error: 'Image search is temporarily overloaded — please retry.',
      });
      expect(res._getHeader('Cache-Control')).toBe('no-store');
      expect(res._getHeader('Retry-After')).toBe('2');
    }
  );

  // A MeiliSearchApiError carries a STRUCTURED JSON error body — for a 5xx that
  // is more likely a deterministic Meili-internal error than a transient
  // brownout, so ONLY the unambiguous gateway statuses 502/503/504 reclassify to
  // 503 (audit 🟡 #1). A JSON-body 408/429/500 ApiError is NOT masked.
  it.each([502, 503, 504])(
    'maps a MeiliSearchApiError(httpStatus=%i, gateway 5xx) to a retryable 503',
    async (status) => {
      mockGetImagesFromFeed.mockRejectedValue(makeApiError(status));
      const { req, res } = createMocks({ query: { limit: '10' } });

      await handler(req, res);

      expect(res._getStatusCode()).toBe(503);
      expect(res._getHeader('Cache-Control')).toBe('no-store');
      expect(res._getHeader('Retry-After')).toBe('2');
    }
  );

  it.each([408, 429])(
    'does NOT mask a MeiliSearchApiError(httpStatus=%i, JSON body) as 503 — only the Communication/transport path treats 408/429 as transient',
    async (status) => {
      mockGetImagesFromFeed.mockRejectedValue(makeApiError(status));
      const { req, res } = createMocks({ query: { limit: '10' } });

      await handler(req, res);

      expect(res._getStatusCode()).not.toBe(503);
      expect(res._getHeader('Retry-After')).toBeUndefined();
    }
  );

  it('maps a MeiliSearchTimeOutError to a retryable 503', async () => {
    const e = new Error('timeout of 5000ms has exceeded ...') as Error & { name: string };
    e.name = 'MeiliSearchTimeOutError';
    mockGetImagesFromFeed.mockRejectedValue(e);
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(503);
    expect(res._getHeader('Retry-After')).toBe('2');
  });

  it('maps a TRPCError SERVICE_UNAVAILABLE (the service-wrapped path) to 503 WITH no-store + Retry-After', async () => {
    // 🔴 A REAL `TRPCError`, not `Object.assign(new Error, { name: 'TRPCError' })`.
    // The duck-typed stand-in this test used to build was indistinguishable from a
    // real one under `getHTTPStatusCodeFromError` (which only reads `.code`) but
    // NOT under `instanceof`, which both this route and `handleEndpointError` now
    // use. The service layer constructs these with `new TRPCError`, and a repo-wide
    // sweep finds no production site that fabricates a duck-typed one, so the real
    // instance is the faithful fixture — the stand-in was quietly testing a shape
    // production never produces.
    const trpcError = new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Image search is temporarily overloaded — please retry.',
    });
    mockGetImagesFromFeed.mockRejectedValue(trpcError);
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(503);
    expect(res._getHeader('Cache-Control')).toBe('no-store');
    expect(res._getHeader('Retry-After')).toBe('2');
    // 🔴 THE BODY, which this test never asserted. Status + headers were green
    // through a draft of civitai#3845/TIER-1 in which this path fell through to
    // `handleEndpointError` and answered `{ message }`, while the raw-SDK
    // transient path two branches up answered `{ error }` — the same route
    // emitting the retry hint under two different keys at 503, with nothing
    // failing. Asserted by VALUE, and byte-identical to the raw-path assertion in
    // the `MeiliSearchCommunicationError` case above: that equality is the
    // property, so a future change that re-splits the two paths goes red here.
    expect(res._getJSONData()).toEqual({
      error: 'Image search is temporarily overloaded — please retry.',
    });
  });

  it('does NOT mask a TRPCError NOT_FOUND as 503 — keeps its real 404 (no Retry-After)', async () => {
    const notFound = new TRPCError({ code: 'NOT_FOUND', message: 'Image not found' });
    mockGetImagesFromFeed.mockRejectedValue(notFound);
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(404);
    // 🔴 SHAPE CHANGE, civitai#3845 TIER 1. This route's non-2xx body used to be
    // the hand-rolled `{ error: <message>, code: <tRPC code> }`. Delegating to
    // `handleEndpointError` adopts the shared 4xx shape — `{ message }` — which is
    // the same trade `/api/v1/users` made when it was consolidated. The `code`
    // discriminator survives on a genericized 5xx, where the full envelope
    // (`{ error, message, code }`) is emitted; at a 4xx the STATUS is the
    // discriminator. Asserted by value so a future change to either is visible
    // here rather than only to a consumer.
    expect(res._getJSONData()).toEqual({ message: 'Image not found' });
    expect(res._getHeader('Retry-After')).toBeUndefined();
  });

  it.each([400, 401, 403])(
    'does NOT mask a non-transient upstream %i (real client/app error) as 503',
    async (status) => {
      // A 4xx-other from the SDK (e.g. malformed filter / auth) must surface as a
      // hard error, NOT a retryable 503. It isn't a TRPCError, so it falls to the
      // generic mapping → 500 (the correct "genuine failure must still surface"
      // behaviour). The key assertion: it is NOT 503 and carries NO Retry-After.
      mockGetImagesFromFeed.mockRejectedValue(makeCommunicationError(status));
      const { req, res } = createMocks({ query: { limit: '10' } });

      await handler(req, res);

      expect(res._getStatusCode()).not.toBe(503);
      expect(res._getHeader('Retry-After')).toBeUndefined();
    }
  );

  it('does NOT mask a deterministic MeiliSearchApiError(httpStatus=500) (JSON body) as 503 — bubbles to 500, no Retry-After', async () => {
    // A structured-JSON Meili 500 is a deterministic Meili-internal error, NOT a
    // transient brownout — it must surface as a hard error, never a retryable
    // 503 (audit 🟡 #1 masking-guard). It isn't a TRPCError, so it falls to the
    // generic mapping → 500.
    mockGetImagesFromFeed.mockRejectedValue(makeApiError(500));
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).not.toBe(503);
    expect(res._getHeader('Retry-After')).toBeUndefined();
  });

  it('DOES map a transport-layer MeiliSearchCommunicationError(statusCode=500) (empty body) to a retryable 503', async () => {
    // Contrast with the ApiError above: an empty/non-JSON-body 500 is the
    // genuinely-transient transport case → 503 with Retry-After.
    mockGetImagesFromFeed.mockRejectedValue(makeCommunicationError(500));
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(503);
    expect(res._getHeader('Cache-Control')).toBe('no-store');
    expect(res._getHeader('Retry-After')).toBe('2');
  });

  it('does NOT mask a generic app error (null deref) as 503 — bubbles to 500', async () => {
    mockGetImagesFromFeed.mockRejectedValue(new Error('cannot read properties of undefined'));
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).not.toBe(503);
    expect(res._getHeader('Retry-After')).toBeUndefined();
  });

  it('happy path is unchanged (200) with no Retry-After header', async () => {
    mockGetImagesFromFeed.mockResolvedValue(mockImagesResult);
    const { req, res } = createMocks({ query: { limit: '10' } });

    await handler(req, res);

    expect(res._getStatusCode()).toBe(200);
    expect(res._getHeader('Retry-After')).toBeUndefined();
  });

  const mockImagesResult = {
    items: [
      {
        id: 100,
        url: 'test-uuid',
        hash: 'U36kF+Z#',
        width: 832,
        height: 1216,
        nsfwLevel: 1,
        type: 'image',
        createdAt: new Date('2026-03-04T16:10:46.428Z'),
        postId: 27016856,
        stats: {},
        user: { username: 'forest919' },
        baseModel: 'Anima',
        modelVersionIds: [2653283],
        tags: [],
      },
    ],
    nextCursor: 'cursor_val',
  };
});

// The feed (non-legacy) path reads `cursor` as a search OFFSET, never through `parseCursor`.
describe('/api/v1/images feed-path offset cursor', () => {
  const feedResult = { items: [], nextCursor: undefined };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerAuthSession.mockResolvedValue(null);
    mockGetFeatureFlags.mockReturnValue({ datapacketRead: false, canViewNsfw: false });
    mockGetImagesFromFeed.mockResolvedValue(feedResult);
    mockGetAllImages.mockResolvedValue(feedResult);
    mockImageMetaCacheFetch.mockResolvedValue({});
  });

  async function request(query: Record<string, string>) {
    const { req, res } = createMocks({ query: { limit: '1', ...query } });
    await handler(req, res);
    return res;
  }

  it.each([
    ['-5', 'out of range'],
    ['2147483648', 'out of range'],
    ['99999999999', 'out of range'],
    ['-5|1700000000123', 'out of range'],
    ['1.5', 'not a feed offset'],
    ['abc', 'not a feed offset'],
    ['1|2|3', 'not a feed offset'],
    ['2024-01-01T00:00:00.000Z', 'not a feed offset'],
  ])('rejects cursor=%s with a 400 before searching', async (cursor, reason) => {
    const res = await request({ cursor });

    expect(res._getStatusCode()).toBe(400);
    expect(res._getJSONData().message).toContain(`Invalid cursor: ${reason}`);
    expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
  });

  it.each(['0', '1', '2147483647', '2|1700000000123', '2147483647|1700000000123', ''])(
    '[invariant] accepts cursor=%j and hands it to the feed search unchanged',
    async (cursor) => {
      const res = await request({ cursor });

      expect(res._getStatusCode()).toBe(200);
      expect(mockGetImagesFromFeed).toHaveBeenCalledTimes(1);
      expect(mockGetImagesFromFeed.mock.calls[0][0].cursor).toBe(cursor);
    }
  );

  it.each(['1.5', '-1', '2147483648', '99999999999', 'abc'])(
    'rejects browsingLevel=%s with a 400 before searching',
    async (browsingLevel) => {
      const res = await request({ browsingLevel });

      expect(res._getStatusCode()).toBe(400);
      expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
    }
  );

  it.each(['0', '1', '31'])('[invariant] accepts browsingLevel=%s', async (browsingLevel) => {
    const res = await request({ browsingLevel });

    expect(res._getStatusCode()).toBe(200);
    expect(mockGetImagesFromFeed).toHaveBeenCalledTimes(1);
  });

  it('[invariant] leaves the legacy path (modelId without modelVersionId) to parseCursor', async () => {
    const res = await request({ cursor: '-5', modelId: '4201' });

    expect(res._getStatusCode()).toBe(200);
    expect(mockGetAllImages).toHaveBeenCalledTimes(1);
    expect(mockGetAllImages.mock.calls[0][0].cursor).toBe('-5');
    expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
  });

  // Round trip through the REAL emitter and parser (event-engine-common feeds/base.ts): a
  // `nextCursor` the feed issues must be accepted here and read back as the offset it encodes.
  it('[invariant] accepts the nextCursors the feed emits, and the feed reads them back as the next offset', async () => {
    const searchOffsets: number[] = [];
    let withSortAt = true;
    const index = {
      search: vi.fn(async (_q: unknown, opts: { limit: number; offset: number }) => {
        searchOffsets.push(opts.offset);
        return {
          hits: Array.from({ length: opts.limit }, (_, i) => ({
            id: 900 + i,
            ...(withSortAt && { sortAtUnix: 1700000000100 + i }),
          })),
        };
      }),
    };
    const feed = new ImagesFeed(
      () => ({ index: () => index } as never),
      {} as never,
      {} as never,
      {} as never,
      {} as never
    );
    const feedInput = { limit: 2, browsingLevel: 1 } as never;

    const first = await feed.query(feedInput);
    expect(first.nextCursor).toBe('2|1700000000101');

    // Highest offset the bound admits; the emitter must still produce a cursor we accept.
    const last = await feed.query({ ...(feedInput as object), cursor: '2147483645' } as never);
    expect(last.nextCursor).toBe('2147483647|1700000000101');

    // A document without `sortAtUnix` still yields a cursor, with a non-numeric suffix.
    withSortAt = false;
    const unsorted = await feed.query({ ...(feedInput as object), cursor: '4' } as never);
    expect(unsorted.nextCursor).toBe('6|undefined');

    const emittedCursors = [first.nextCursor, last.nextCursor, unsorted.nextCursor] as string[];
    for (const emitted of emittedCursors) {
      vi.clearAllMocks();
      mockGetImagesFromFeed.mockResolvedValue(feedResult);
      const res = await request({ limit: '2', cursor: emitted });
      expect(res._getStatusCode()).toBe(200);
      expect(mockGetImagesFromFeed.mock.calls[0][0].cursor).toBe(emitted);
    }

    await feed.query({ ...(feedInput as object), cursor: first.nextCursor } as never);
    expect(searchOffsets).toEqual([0, 2147483645, 4, 2]);
  });
});

// `generationDataRequiresLogin`: `withMeta` stays part of this API, but while the flag is on each
// `withMeta=true` request is counted against the `images-meta` limit (per IP signed out, per user
// signed in or keyed), and a caller over it gets a 429 no cache keeps. Without `withMeta`, or with
// the flag off, nothing is counted. Access policy: generationDataRequiresLogin
// (civitai/civitai#11617).
describe('/api/v1/images?withMeta=true and generationDataRequiresLogin', () => {
  const META = { prompt: 'a lighthouse at dusk', seed: 42 };
  const incrBy = redisMock.redis.incrBy as unknown as ReturnType<typeof vi.fn>;
  const metaKeys = () =>
    incrBy.mock.calls.map(([key]) => String(key)).filter((key) => key.includes(':images-meta:'));
  const flags = (on: boolean) =>
    mockGetFeatureFlags.mockReturnValue({
      datapacketRead: false,
      ...(on ? { generationDataRequiresLogin: true } : {}),
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerAuthSession.mockResolvedValue(null);
    const found = {
      items: [{ id: 100, url: 'u', nsfwLevel: 1, type: 'image', user: { username: 'a' } }],
      nextCursor: undefined,
    };
    mockGetImagesFromFeed.mockResolvedValue(found);
    mockGetAllImages.mockResolvedValue(found);
    mockImageMetaCacheFetch.mockResolvedValue({ 100: { id: 100, meta: META } });
    incrBy.mockResolvedValue(1);
    (redisMock.redis.ttl as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(17);
  });

  it.each([
    ['signed out, per IP', null, ':images-meta:ip:'],
    ['signed in, per user', { user: { id: 9 } }, ':images-meta:user:9'],
  ])('ON (%s): counted, and served with meta', async (_l, session, bucket) => {
    flags(true);
    mockGetServerAuthSession.mockResolvedValue(session);
    const { req, res } = createMocks({ query: { limit: '10', withMeta: 'true' } });
    await handler(req, res);
    expect(metaKeys()).toHaveLength(1);
    expect(metaKeys()[0]).toContain(bucket);
    expect(res._getStatusCode()).toBe(200);
    expect(res._getJSONData().items[0].meta).toEqual(META);
  });

  it('ON, the 31st signed-out request in a minute: 429, Retry-After, no-store, nothing read', async () => {
    flags(true);
    incrBy.mockResolvedValue(31);
    const { req, res } = createMocks({ query: { limit: '10', withMeta: 'true' } });
    await handler(req, res);
    expect(res._getStatusCode()).toBe(429);
    expect(res._getHeader('retry-after')).toBe('17');
    expect(res._getHeader('cache-control')).toBe('no-store, max-age=0');
    expect(res._getJSONData()).toMatchObject({
      error: 'Rate limit exceeded, please retry shortly.',
      rateLimit: { retryAfterSeconds: 17 },
    });
    expect(res._getJSONData().rateLimit).not.toHaveProperty('id');
    expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
    expect(mockImageMetaCacheFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['OFF, withMeta', false, { limit: '10', withMeta: 'true' }],
    ['ON, without withMeta', true, { limit: '10' }],
  ])('%s: nothing is counted', async (_l, on, query) => {
    flags(on);
    const { req, res } = createMocks({ query });
    await handler(req, res);
    expect(metaKeys()).toEqual([]);
    expect(res._getStatusCode()).toBe(200);
  });
});

// The feed-go port's goldens (apps/feed-go/testdata/golden/v1-images-meta/cases.json): this handler,
// with the real limiter on the mocked cache client, must answer each case exactly as recorded there,
// so feed-go's copy of the images-meta limit and its 429 (internal/server/gendata_golden_test.go) is
// held to what Node does. A case names the viewer, the flag as evaluated for that viewer, the window's
// count after this request's INCR and the TTL the store reports, at a frozen instant.
describe('/api/v1/images?withMeta=true: the feed-go images-meta goldens', () => {
  type MetaCase = {
    name: string;
    viewer: { id: number; credential: 'session' | 'key' } | null;
    flag: boolean;
    query?: Record<string, string>;
    count: number;
    ttl: number;
    expect: {
      status: number;
      counted: string | null;
      headers?: Record<string, string>;
      body?: string;
      etag?: string;
    };
  };
  const golden = JSON.parse(
    readFileSync(join(process.cwd(), 'apps/feed-go/testdata/golden/v1-images-meta/cases.json'), 'utf8')
  ) as { now: string; ip: string; cases: MetaCase[] };
  const incrBy = redisMock.redis.incrBy as unknown as ReturnType<typeof vi.fn>;
  const ttl = redisMock.redis.ttl as unknown as ReturnType<typeof vi.fn>;
  const META = { prompt: 'a lighthouse at dusk', seed: 42 };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(golden.now));
    const found = {
      items: [{ id: 100, url: 'u', nsfwLevel: 1, type: 'image', user: { username: 'a' } }],
      nextCursor: undefined,
    };
    mockGetImagesFromFeed.mockResolvedValue(found);
    mockGetAllImages.mockResolvedValue(found);
    mockImageMetaCacheFetch.mockResolvedValue({ 100: { id: 100, meta: META } });
  });
  afterEach(() => vi.useRealTimers());

  it('covers every outcome (control)', () => {
    const names = golden.cases.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const viewer of [null, 'session', 'key'])
      for (const [flag, status] of [
        [true, 200],
        [true, 429],
        [false, 200],
      ] as const)
        expect(
          golden.cases.some(
            (c) =>
              (c.viewer?.credential ?? null) === viewer &&
              c.flag === flag &&
              c.expect.status === status
          ),
          `${viewer} flag=${flag} ${status}`
        ).toBe(true);
  });

  it.each(golden.cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const user = c.viewer ? { id: c.viewer.id } : null;
    mockGetServerAuthSession.mockResolvedValue(user ? { user } : null);
    mockGetFeatureFlags.mockReturnValue({
      datapacketRead: false,
      ...(c.flag ? { generationDataRequiresLogin: true } : {}),
    });
    incrBy.mockResolvedValue(c.count);
    ttl.mockResolvedValue(c.ttl);
    const { req, res } = createMocks({ query: c.query ?? { limit: '10', withMeta: 'true' } });
    (req.headers as Record<string, string>)['cf-connecting-ip'] = golden.ip;
    if (c.viewer?.credential === 'key')
      (req.headers as Record<string, string>).authorization = 'Bearer golden-key';

    await handler(req, res);

    // Node evaluates the flag as the request's user (signed out: none).
    expect(mockGetFeatureFlags).toHaveBeenCalledWith(
      expect.objectContaining({ user: user ? expect.objectContaining(user) : undefined })
    );
    const counted = incrBy.mock.calls
      .map(([key]) => String(key))
      .filter((key) => key.includes(':images-meta:'));
    expect(counted).toEqual(c.expect.counted ? [prefixCacheKey(c.expect.counted)] : []);
    expect(res._getStatusCode()).toBe(c.expect.status);
    if (c.expect.status === 200) {
      expect(res._getJSONData().items[0].meta).toEqual(META);
      return;
    }
    for (const [name, value] of Object.entries(c.expect.headers ?? {}))
      expect(res._getHeader(name), name).toBe(value);
    const body = JSON.stringify(res._getJSONData());
    expect(body).toBe(c.expect.body);
    expect(generateETag(body)).toBe(c.expect.etag);
    expect(mockGetImagesFromFeed).not.toHaveBeenCalled();
  });
});
