import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { setEnv } from '~/__tests__/mocks/env.mock';

/**
 * The DARK-POSTURE + external-before-onsite GA (Phase 1) gate on the unified store
 * read path.
 *
 * `appListings.listAvailable` / `getAppDetail` / `listReviews` are
 * `publicProcedure`s behind `enforceAppListingsReadFlag`, which now resolves a
 * STORE VISIBILITY SCOPE (`resolveStoreVisibilityScope(ctx.user)`) onto
 * `ctx._storeScope` that the 3 procs branch on:
 *   - `none`            → EMPTY page / NOT_FOUND, service NOT consulted (dark).
 *   - `full`            → served with `scope: 'full'` (mods + testers, all kinds).
 *   - `public-external` → served with `scope: 'public-external'` (offsite-only; the
 *     onsite exclusion is enforced in the service — here we assert the SCOPE is
 *     threaded down AND that a service-returned null/empty (onsite) becomes a
 *     router-level 404/empty).
 *
 * `resolveStoreVisibilityScope` is mocked with a faithful per-caller impl (mod →
 * `full`; a `publicExternal` toggle → `public-external`; else `none`). The read
 * services are mocked so importing the router doesn't drag in the generated Prisma
 * client, and so we can assert "NOT consulted" + the exact scope passed.
 */

const {
  mockResolveStoreVisibilityScope,
  mockListAvailableListings,
  mockListStoreListingsBySlugs,
  mockGetListingDetail,
  mockGetListingCard,
  mockListAppListingReviews,
  mockGetHidden,
  mockResolveStoreVisibleListingRef,
} = vi.hoisted(() => ({
  mockResolveStoreVisibleListingRef: vi.fn(),
  mockListStoreListingsBySlugs: vi.fn(),
  mockGetHidden: vi.fn(),
  mockResolveStoreVisibilityScope: vi.fn(),
  mockListAvailableListings: vi.fn(),
  mockGetListingDetail: vi.fn(),
  mockGetListingCard: vi.fn(),
  mockListAppListingReviews: vi.fn(),
}));

// The read middleware now resolves a store-visibility SCOPE.
vi.mock('~/server/services/app-blocks-flag', () => ({
  resolveStoreVisibilityScope: mockResolveStoreVisibilityScope,
  // 🔴 THE READ MIDDLEWARE NOW RESOLVES TWO AXES. A one-key factory here makes the WHOLE
  // file fail to import (`No "resolveViewerAudienceFloor" export is defined on the … mock`)
  // rather than failing one case, which is why it is stubbed rather than left out.
  // `public` is the least-privileged floor, so these scope cases keep asserting the SURFACE
  // gate in isolation — exactly what they were written to cover.
  resolveViewerAudienceFloor: vi.fn(async () => 'public'),
}));
// The read services are dynamically imported by the procs; mock them so the DB /
// generated client is never loaded, and so we can assert "NOT consulted" + scope.
vi.mock('~/server/services/blocks/app-listing.service', () => ({
  listAvailableListings: (...a: unknown[]) => mockListAvailableListings(...a),
  listStoreListingsBySlugs: (...a: unknown[]) => mockListStoreListingsBySlugs(...a),
  getListingDetail: (...a: unknown[]) => mockGetListingDetail(...a),
  getListingCard: (...a: unknown[]) => mockGetListingCard(...a),
  getListingHiddenByBrowsingLevel: (...a: unknown[]) => mockGetHidden(...a),
  resolveStoreVisibleListingRef: (...a: unknown[]) => mockResolveStoreVisibleListingRef(...a),
}));
vi.mock('~/server/services/blocks/app-listing-review.service', () => ({
  listAppListingReviews: (...a: unknown[]) => mockListAppListingReviews(...a),
}));
// rateLimit pulls in redis; the gate under test is the flag middleware, so stub
// it to a pass-through (mirrors blocks.router.flag-gate.test.ts).
vi.mock('~/server/middleware.trpc', async () => {
  const { middleware } = await import('~/server/trpc');
  return { rateLimit: () => middleware(async ({ next }) => next()) };
});
// server-domain pulls in env/host helpers; the maturity host-check is not the
// unit under test (default SFW / non-red).
vi.mock('~/server/utils/server-domain', () => ({
  isHostForColor: () => false,
  isRedCapableHost: () => false,
}));

// The listings read model's flag at `serve` for this whole file (a boundary module, spread so every
// other export is real). Serving needs APP_INDEX_URL and a viewer key, which only the read-model
// case below sets: every other case is `unconfigured` and reads the database exactly as before.
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const original = await importOriginal<typeof FliptClient>();
  return {
    ...original,
    getFliptLocalOverride: (flag: string) =>
      flag === 'app-listings-read-model' ? 'serve' : original.getFliptLocalOverride(flag),
  };
});

import type * as FliptClient from '~/server/flipt/client';
import { appListingsRouter } from '../app-listings.router';
import { TokenScope } from '~/shared/constants/token-scope.constants';

type ScopeUser = { isModerator?: boolean } | undefined;

/**
 * Faithful stand-in for `resolveStoreVisibilityScope`: a moderator (or app-listings
 * grantee, modeled here as `isModerator`) → `full`; else, when the public-external
 * flag is toggled ON, any viewer (incl. anon) → `public-external`; else → `none`.
 */
let publicExternal = false;
function fakeResolveScope(opts?: {
  user?: ScopeUser;
}): Promise<'full' | 'public-external' | 'none'> {
  if (opts?.user?.isModerator) return Promise.resolve('full');
  if (publicExternal) return Promise.resolve('public-external');
  return Promise.resolve('none');
}

function fakeCtx(user: unknown, features: Record<string, boolean> = {}) {
  return {
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: { host: 'example.test' } } as never,
    res: { setHeader: () => undefined } as never,
    cache: { edgeTTL: 0 },
    features: features as never,
    track: undefined,
  };
}

const modUser = { id: 1, isModerator: true, tier: 'free', username: 'mod' };
const normalUser = { id: 2, isModerator: false, tier: 'free', username: 'user' };

beforeEach(() => {
  publicExternal = false;
  mockResolveStoreVisibilityScope.mockReset();
  mockResolveStoreVisibilityScope.mockImplementation(fakeResolveScope);
  mockListAvailableListings.mockReset();
  mockListAvailableListings.mockResolvedValue({ items: [{ id: 'apl_1' }], nextCursor: undefined });
  mockGetListingDetail.mockReset();
  mockGetListingDetail.mockResolvedValue({ id: 'apl_1', slug: 'x', kind: 'offsite' });
  mockListAppListingReviews.mockReset();
  mockListAppListingReviews.mockResolvedValue({ items: [{ id: 5 }], nextCursor: undefined });
});

describe('appListings.listAvailable — scope gate', () => {
  it('anonymous (none): empty page, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    const result = await caller.listAvailable({ limit: 20 });
    expect(result).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailableListings).not.toHaveBeenCalled();
    expect(mockResolveStoreVisibilityScope).toHaveBeenCalledWith({ user: undefined });
  });

  it('non-moderator (none): empty page, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(normalUser) as never);
    const result = await caller.listAvailable({ limit: 20 });
    expect(result).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAvailableListings).not.toHaveBeenCalled();
  });

  it('moderator (full): served with scope=full', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    const result = await caller.listAvailable({ limit: 20 });
    expect(result).toEqual({ items: [{ id: 'apl_1' }], nextCursor: undefined });
    expect(mockListAvailableListings).toHaveBeenCalledTimes(1);
    expect(mockListAvailableListings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'full' })
    );
  });

  it('public-external flag on, anon: served with scope=public-external (offsite-only, proves anon-capable)', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    const result = await caller.listAvailable({ limit: 20 });
    expect(result).toEqual({ items: [{ id: 'apl_1' }], nextCursor: undefined });
    expect(mockListAvailableListings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });

  it('public-external flag on, MOD still resolves full (public flag never narrows a mod)', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await caller.listAvailable({ limit: 20 });
    expect(mockListAvailableListings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'full' })
    );
  });
});

describe('appListings.getAppDetail — scope gate', () => {
  it('anonymous (none): NOT_FOUND, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await expect(caller.getAppDetail({ slug: 'foo' })).rejects.toBeInstanceOf(TRPCError);
    expect(mockGetListingDetail).not.toHaveBeenCalled();
  });

  it('non-moderator (none): NOT_FOUND, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(normalUser) as never);
    await expect(caller.getAppDetail({ slug: 'foo' })).rejects.toBeInstanceOf(TRPCError);
    expect(mockGetListingDetail).not.toHaveBeenCalled();
  });

  it('moderator (full): detail served with scope=full', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    const result = await caller.getAppDetail({ slug: 'foo' });
    expect(result).toMatchObject({ id: 'apl_1' });
    expect(mockGetListingDetail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'full' })
    );
  });

  it('public-external, offsite listing: served with scope=public-external', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    const result = await caller.getAppDetail({ slug: 'ext' });
    expect(result).toMatchObject({ id: 'apl_1' });
    expect(mockGetListingDetail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });

  it('public-external, ONSITE listing (service → null): NOT_FOUND', async () => {
    // The service applies the kind gate: an onsite listing under public-external
    // returns null → the router maps that to NOT_FOUND (no id/slug bypass).
    publicExternal = true;
    mockGetListingDetail.mockResolvedValue(null);
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await expect(caller.getAppDetail({ id: 'apl_onsite' })).rejects.toBeInstanceOf(TRPCError);
    expect(mockGetListingDetail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });
});

describe('appListings.getPublishedSource / getPublishedSourceDownload — the store detail’s gate', () => {
  // The source view is readable exactly where the store detail is: the same scope, floor, host and
  // browsing level reach `resolveStoreVisibleListingRef`, and a listing it hides is NOT_FOUND.
  beforeEach(() => {
    mockResolveStoreVisibleListingRef.mockReset();
    mockResolveStoreVisibleListingRef.mockResolvedValue(null);
  });
  const notPublic = { code: 'NOT_FOUND', message: "This app's source is not public." };

  it('anonymous (none): NOT_FOUND, the gate not even consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await expect(caller.getPublishedSource({ slug: 'foo' })).rejects.toMatchObject(notPublic);
    await expect(caller.getPublishedSourceDownload({ slug: 'foo' })).rejects.toMatchObject(
      notPublic
    );
    expect(mockResolveStoreVisibleListingRef).not.toHaveBeenCalled();
  });

  it('moderator (full): the detail gate is asked with the request’s scope, and a hidden listing is NOT_FOUND', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await expect(caller.getPublishedSource({ slug: 'foo' })).rejects.toMatchObject(notPublic);
    await expect(caller.getPublishedSourceDownload({ slug: 'foo' })).rejects.toMatchObject(
      notPublic
    );
    expect(mockResolveStoreVisibleListingRef).toHaveBeenCalledTimes(2);
    for (const [input, opts] of mockResolveStoreVisibleListingRef.mock.calls) {
      expect(input).toEqual({ slug: 'foo' });
      expect(opts).toMatchObject({ scope: 'full', floor: 'public', redCapable: false });
    }
  });
});

describe('appListings.listReviews — scope gate', () => {
  it('anonymous (none): empty, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    const result = await caller.listReviews({ appListingId: 'apl_1', limit: 20 });
    expect(result).toEqual({ items: [], nextCursor: undefined });
    expect(mockListAppListingReviews).not.toHaveBeenCalled();
  });

  it('moderator (full): served with scope=full', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    const result = await caller.listReviews({ appListingId: 'apl_1', limit: 20 });
    expect(result).toEqual({ items: [{ id: 5 }], nextCursor: undefined });
    expect(mockListAppListingReviews).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'full' })
    );
  });

  it('public-external: served with scope=public-external (offsite-only enforced in service)', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await caller.listReviews({ appListingId: 'apl_1', limit: 20 });
    expect(mockListAppListingReviews).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });

  it('public-external, onsite listing (service → empty): empty page returned', async () => {
    publicExternal = true;
    mockListAppListingReviews.mockResolvedValue({ items: [], nextCursor: undefined });
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    const result = await caller.listReviews({ appListingId: 'apl_onsite', limit: 20 });
    expect(result).toEqual({ items: [], nextCursor: undefined });
  });
});

describe('appListings.listAvailable — the sub-listing response-shape flag', () => {
  // Sub-listing cards are a different shape, so a caller must ASK for them (only the store grid
  // does) AND the viewer must have the flag. Each row changes one of the two.
  it.each([
    ['flag on, opted in', true, true, true],
    ['flag on, not opted in', true, undefined, false],
    ['flag on, opted out', true, false, false],
    ['flag off, opted in', false, true, false],
  ] as const)('%s', async (_label, flag, optIn, expected) => {
    const caller = appListingsRouter.createCaller(
      fakeCtx(modUser, flag ? { appStoreSubListings: true } : {}) as never
    );
    await caller.listAvailable({ limit: 20, includeSubListings: optIn });
    expect(mockListAvailableListings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ includeSubListings: expected })
    );
  });

  // The request browsing level, not the stored preference: a viewer who switched mature content
  // off keeps an old saved level that must not reach the image check.
  it.each([
    ['mature on, nsfw domain', { showNsfw: true, browsingLevel: 7 }, { canViewNsfw: true }, 7],
    ['mature off, nsfw domain', { showNsfw: false, browsingLevel: 7 }, { canViewNsfw: true }, 1],
    ['sfw domain', { showNsfw: true, browsingLevel: 28 }, { canViewNsfw: false }, 3],
  ])('passes the request browsing level (%s)', async (_label, prefs, flags, expected) => {
    const caller = appListingsRouter.createCaller(
      fakeCtx({ ...modUser, ...prefs }, flags) as never
    );
    await caller.listAvailable({ limit: 20 });
    expect(mockListAvailableListings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ viewerBrowsingLevel: expected })
    );
  });
});

// The store's text search goes to the app index only for a viewer whose `app-index-search` flag is
// on: the flag reaches `storeGridRequest` through the procedure's `features: ctx.features`. A
// procedure that passed a narrower features object, or none, would keep every viewer on the
// database search with every service test still green.
describe('appListings.listAvailable — the app-index-search flag reaches the store search', () => {
  const INDEX_URL = 'http://app-index.invalid/';
  let fetched: string[];
  beforeEach(() => {
    setEnv({ APP_INDEX_URL: INDEX_URL, APP_INDEX_SEARCH_COMPARE_SAMPLE: 0 });
    fetched = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return Response.json({
        results: [
          { slug: 'orbit-forge', name: 'Orbit Forge', tagline: '', iconUrl: '', rating: 'g' },
        ],
      });
    });
    mockListStoreListingsBySlugs.mockReset();
    mockListStoreListingsBySlugs.mockResolvedValue([{ id: 'apl_orbit', slug: 'orbit-forge' }]);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setEnv({ APP_INDEX_URL: undefined });
  });
  // An SFW viewer on an SFW host, the audience the index holds.
  const sfwMod = { ...modUser, showNsfw: false, browsingLevel: 1 };

  it('flag on: the index answers the search', async () => {
    const caller = appListingsRouter.createCaller(
      fakeCtx(sfwMod, { appIndexSearch: true }) as never
    );
    const res = await caller.listAvailable({ limit: 20, query: 'orbit' });
    expect(fetched).toEqual([`${INDEX_URL}search?q=orbit&limit=20`]);
    expect(res).toEqual({
      items: [{ id: 'apl_orbit', slug: 'orbit-forge' }],
      nextCursor: undefined,
      search: 'index',
      indexSearchRoutable: true,
    });
  });

  it('flag off: the database search, and no index call', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(sfwMod, {}) as never);
    const res = await caller.listAvailable({ limit: 20, query: 'orbit' });
    expect(fetched).toEqual([]);
    expect(res).toEqual({ items: [{ id: 'apl_1' }], nextCursor: undefined });
  });
});

// The detail read gates each listing image by the viewer's level on a red-capable host, so it
// needs the same request browsing level the list read gets. Dropping it would leave every
// detail page on a red host at the anonymous floor, with every service test still green.
describe('appListings.getAppDetail — the request browsing level reaches the media gate', () => {
  it.each([
    ['mature on, nsfw domain', { showNsfw: true, browsingLevel: 7 }, { canViewNsfw: true }, 7],
    ['mature off, nsfw domain', { showNsfw: false, browsingLevel: 7 }, { canViewNsfw: true }, 1],
    ['sfw domain', { showNsfw: true, browsingLevel: 28 }, { canViewNsfw: false }, 3],
  ])('passes it (%s)', async (_label, prefs, flags, expected) => {
    const caller = appListingsRouter.createCaller(
      fakeCtx({ ...modUser, ...prefs }, flags) as never
    );
    await caller.getAppDetail({ slug: 'foo' });
    expect(mockGetListingDetail).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ viewerBrowsingLevel: expected })
    );
  });
});

describe('the viewer handed to the store reads (for the viewer-scoped `restrictedAudience`)', () => {
  // The service derives the badge from this viewer; a proc that dropped it, or hardcoded
  // `isModerator`, would silently fall back to anonymous with every service test still green.
  it('listAvailable passes the session user id + moderator flag', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await caller.listAvailable({ limit: 20 });
    expect(mockListAvailableListings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ viewer: { userId: 1, isModerator: true } })
    );
  });

  it('listAvailable: a signed-in NON-moderator is passed as such', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(normalUser) as never);
    await caller.listAvailable({ limit: 20 });
    expect(mockListAvailableListings).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ viewer: { userId: 2, isModerator: false } })
    );
  });

  it('getAppDetail passes the session viewer; anonymous is { userId: null, isModerator: false }', async () => {
    const mod = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await mod.getAppDetail({ slug: 'foo' });
    expect(mockGetListingDetail).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ viewer: { userId: 1, isModerator: true } })
    );
    publicExternal = true;
    const anon = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await anon.getAppDetail({ slug: 'ext' });
    expect(mockGetListingDetail).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ viewer: { userId: null, isModerator: false } })
    );
  });
});

describe('appListings.getAppCard — scope gate', () => {
  it('anonymous (none): NOT_FOUND, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await expect(caller.getAppCard({ slug: 'foo' })).rejects.toBeInstanceOf(TRPCError);
    expect(mockGetListingCard).not.toHaveBeenCalled();
  });

  it('moderator (full): card served with scope=full', async () => {
    mockGetListingCard.mockResolvedValue({ id: 'apl_1' });
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await expect(caller.getAppCard({ slug: 'foo' })).resolves.toMatchObject({ id: 'apl_1' });
    expect(mockGetListingCard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'full' })
    );
  });

  it('a listing the service refuses (null): NOT_FOUND', async () => {
    mockGetListingCard.mockResolvedValue(null);
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    await expect(caller.getAppCard({ slug: 'hidden' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('public-external: served with scope=public-external', async () => {
    publicExternal = true;
    mockGetListingCard.mockResolvedValue({ id: 'apl_1' });
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await caller.getAppCard({ slug: 'ext' });
    expect(mockGetListingCard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });

  it('hands the service the session viewer and the request browsing level', async () => {
    mockGetListingCard.mockResolvedValue({ id: 'apl_1' });
    const caller = appListingsRouter.createCaller(
      fakeCtx({ ...modUser, showNsfw: false, browsingLevel: 7 }, { canViewNsfw: true }) as never
    );
    await caller.getAppCard({ slug: 'foo' });
    expect(mockGetListingCard).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ viewer: { userId: 1, isModerator: true }, viewerBrowsingLevel: 1 })
    );
  });
});

/**
 * `appListings.getAppHiddenState` — why the detail page has nothing to show, when the reason is
 * only the viewer's browsing level. Behind the same read gate as `getAppDetail`: a dark scope gets
 * `null` without the service being asked.
 */
describe('appListings.getAppHiddenState — scope gate', () => {
  beforeEach(() => {
    mockGetHidden.mockReset();
    mockGetHidden.mockResolvedValue({ contentRating: 'r' });
  });

  it('anonymous (none): null, service NOT consulted', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await expect(caller.getAppHiddenState({ slug: 'foo' })).resolves.toBeNull();
    expect(mockGetHidden).not.toHaveBeenCalled();
  });

  it('moderator (full): the service answer, asked with scope=full and the request level', async () => {
    const caller = appListingsRouter.createCaller(
      fakeCtx({ ...modUser, showNsfw: true, browsingLevel: 5 }, { canViewNsfw: true }) as never
    );
    await expect(caller.getAppHiddenState({ slug: 'foo' })).resolves.toEqual({
      contentRating: 'r',
    });
    expect(mockGetHidden).toHaveBeenLastCalledWith(
      { slug: 'foo' },
      expect.objectContaining({ scope: 'full', viewerBrowsingLevel: 5 })
    );
  });

  it('public-external: asked with scope=public-external', async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(undefined) as never);
    await caller.getAppHiddenState({ slug: 'ext' });
    expect(mockGetHidden).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ scope: 'public-external' })
    );
  });
});

// The seam between the procedure and the read model: `listAvailable` must hand the store grid
// `serveListingPage` as its grid read. Dropping it (or passing the plain database read) leaves
// every grid page on the database at `serve`, with every service test still green.
describe('appListings.listAvailable — the flag at serve: the read model serves the grid', () => {
  const READ_MODEL_URL = 'http://read-model.invalid/';
  let fetched: string[];
  beforeEach(() => {
    setEnv({
      APP_INDEX_URL: READ_MODEL_URL,
      APP_INDEX_VIEWER_KEY: '0123456789abcdef0123456789abcdef',
      APP_LISTINGS_READ_MODEL_SHADOW_SAMPLE: 0,
    });
    fetched = [];
    vi.stubGlobal('fetch', async (url: string) => {
      fetched.push(url);
      return Response.json({ items: [RM_CARD] });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setEnv({ APP_INDEX_URL: undefined, APP_INDEX_VIEWER_KEY: undefined });
  });

  it("a user-facing grid page is the read model's, and the database is not read", async () => {
    publicExternal = true;
    const caller = appListingsRouter.createCaller(fakeCtx(normalUser) as never);
    const res = await caller.listAvailable({ limit: 20 });
    expect(res.items.map((c) => ('slug' in c ? c.slug : c.id))).toEqual(['rm-only']);
    expect(fetched).toHaveLength(1);
    expect(fetched[0].startsWith(`${READ_MODEL_URL}listings?`)).toBe(true);
    expect(mockListAvailableListings).not.toHaveBeenCalled();
  });

  it('positive control: a moderator stays on the database, and the read model is not asked', async () => {
    const caller = appListingsRouter.createCaller(fakeCtx(modUser) as never);
    const res = await caller.listAvailable({ limit: 20 });
    expect(res).toEqual({ items: [{ id: 'apl_1' }], nextCursor: undefined });
    expect(fetched).toEqual([]);
  });
});

const RM_CARD = {
  id: 'apl_rm_only',
  slug: 'rm-only',
  kind: 'offsite',
  name: 'Read model only',
  tagline: null,
  category: 'utility',
  contentRating: 'pg',
  iconUrl: null,
  coverUrl: null,
  creator: null,
  recommend: { recommendedCount: 0, notRecommendedCount: 0, recommendPct: null },
  reviewCount: 0,
  isBeta: false,
  isOfficial: false,
  openCount: null,
  restrictedAudience: null,
  kindData: { kind: 'offsite', externalUrl: null },
};
