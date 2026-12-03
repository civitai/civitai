import { describe, it, expect, vi, beforeEach } from 'vitest';
// Module scope, not a test body: the page transform is charged here once (see the run-page tests).
import '~/pages/apps/go/[listingId]';

/**
 * `/apps/go/<listingId>` — the page half of the off-site visit redirect. The decision lives in
 * `app-listing-visit.service` (its own unit test); this pins what the PAGE does with it:
 * the store page gate runs first (a viewer without store access is sent to Request access or
 * sign-in, a banned one gets a 404), a refused listing is a 404, an accepted visit is a 302 (never a
 * permanent redirect) to exactly the destination the service returned, and the request's own
 * query string is handed to the service untouched rather than used to build a destination.
 */

const { capturedResolver, mockResolveVisit, mockRateLimit } = vi.hoisted(() => ({
  capturedResolver: { fn: null as null | ((c: any) => Promise<any>) },
  mockResolveVisit: vi.fn<(...a: any[]) => Promise<any>>(),
  mockRateLimit: vi.fn<(...a: any[]) => Promise<any>>(),
}));

vi.mock('~/server/utils/server-side-helpers', () => ({
  createServerSideProps: (opts: { resolver: (c: any) => Promise<any> }) => {
    capturedResolver.fn = opts.resolver;
    return async () => ({ props: {} });
  },
}));
vi.mock('~/server/services/blocks/app-listing-visit.service', () => ({
  resolveAppListingVisit: mockResolveVisit,
}));
vi.mock('~/server/utils/app-visit-rate-limit', () => ({
  checkAppVisitRateLimit: mockRateLimit,
}));

const STORE_ON = { appBlocks: true, appListings: true, canViewNsfw: false };

function args(
  over: { features?: any; query?: Record<string, unknown>; user?: Record<string, unknown> } = {}
) {
  return {
    features: over.features ?? STORE_ON,
    session: over.user ? { user: over.user } : null,
    isClient: false,
    ctx: {
      resolvedUrl: '/apps/go/apl_1?src=store_card',
      params: { listingId: 'apl_1' },
      query: over.query ?? { src: 'store_card' },
      req: { headers: { host: 'civitai.com' } },
      res: { statusCode: 200, setHeader: vi.fn() },
    },
  };
}

describe('/apps/go/<listingId> page', () => {
  beforeEach(() => {
    mockResolveVisit.mockReset();
    mockRateLimit.mockReset();
    mockRateLimit.mockResolvedValue({ allowed: true });
  });

  it('302s (not permanent) to exactly the destination the service resolved', async () => {
    mockResolveVisit.mockResolvedValue({
      destination: 'https://ext.example/app',
      recorded: Promise.resolve(),
    });
    const result = await capturedResolver.fn!(args());
    expect(result).toEqual({
      redirect: { destination: 'https://ext.example/app', statusCode: 302 },
    });
  });

  it('🔴 does NOT await the recording: a `recorded` that never settles still yields the 302', async () => {
    mockResolveVisit.mockResolvedValue({
      destination: 'https://ext.example/app',
      recorded: new Promise<void>(() => undefined),
    });
    const SENTINEL = Symbol('resolver awaited the recording');
    const result = await Promise.race([
      capturedResolver.fn!(args()),
      new Promise((resolve) => setTimeout(() => resolve(SENTINEL), 2000)),
    ]);
    // Fails by ASSERTION at the sentinel if an `await visit.recorded` is ever added — never a hang.
    expect(result).not.toBe(SENTINEL);
    expect(result).toEqual({
      redirect: { destination: 'https://ext.example/app', statusCode: 302 },
    });
  });

  it('hands the route param and the raw query to the service, and never builds a URL from it', async () => {
    mockResolveVisit.mockResolvedValue({
      destination: 'https://ext.example/app',
      recorded: Promise.resolve(),
    });
    const result = await capturedResolver.fn!(
      args({ query: { src: 'detail', url: 'https://evil.example' } })
    );
    const call = mockResolveVisit.mock.calls[0][0];
    expect(call.listingId).toBe('apl_1');
    expect(call.query).toEqual({ src: 'detail', url: 'https://evil.example' });
    expect(result.redirect.destination).toBe('https://ext.example/app');
  });

  it('404s when the service refuses the listing (hidden, on-site, missing)', async () => {
    mockResolveVisit.mockResolvedValue(null);
    expect(await capturedResolver.fn!(args())).toEqual({ notFound: true });
  });

  it('🔴 no store access: Request access (signed in), sign-in (signed out), 404 (banned), before any lookup', async () => {
    const features = { appBlocks: false, appListings: false };
    expect(await capturedResolver.fn!(args({ features, user: { id: 7 } }))).toEqual({
      redirect: {
        destination:
          '/apps/build?request-access=1&returnTo=%2Fapps%2Fgo%2Fapl_1%3Fsrc%3Dstore_card',
        permanent: false,
      },
    });
    expect(await capturedResolver.fn!(args({ features }))).toEqual({
      redirect: {
        destination:
          '/login?returnUrl=%2Fapps%2Fgo%2Fapl_1%3Fsrc%3Dstore_card&reason=perform-action',
        permanent: false,
      },
    });
    expect(
      await capturedResolver.fn!(
        args({ features, user: { id: 9, bannedAt: new Date('2026-09-01T00:00:00Z') } })
      )
    ).toEqual({ notFound: true });
    expect(mockResolveVisit).not.toHaveBeenCalled();
    expect(mockRateLimit).not.toHaveBeenCalled();
  });

  it('429s an actor over the per-minute limit, before any listing lookup', async () => {
    mockRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const a = args();
    const result = await capturedResolver.fn!(a);
    expect(result).toEqual({ props: { rateLimited: true } });
    expect(a.ctx.res.statusCode).toBe(429);
    expect(a.ctx.res.setHeader).toHaveBeenCalledWith('Retry-After', '42');
    expect(mockResolveVisit).not.toHaveBeenCalled();
  });

  it('keys the limit on the signed-in user when there is one', async () => {
    mockResolveVisit.mockResolvedValue(null);
    await capturedResolver.fn!({ ...args(), session: { user: { id: 9 } } });
    expect(mockRateLimit.mock.calls[0][0].userId).toBe(9);
    await capturedResolver.fn!(args());
    expect(mockRateLimit.mock.calls[1][0].userId).toBeNull();
  });
});
