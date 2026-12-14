import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CollectionService from '~/server/services/collection.service';
import { upsertCollection as upsertCollectionService } from '~/server/services/collection.service';
import { getRequestCredential } from '~/server/auth/request-credential';

/**
 * The collections feed shows a collection's own cover only when the viewer may see it; otherwise
 * the collection falls back to covers taken from its items.
 */

const {
  mockGetAllCollections,
  mockGetCollectionCoverImages,
  mockServableCovers,
  mockGetCollectionById,
  mockServableIds,
  mockPermissions,
} = vi.hoisted(() => ({
  mockServableIds: vi.fn(),
  mockPermissions: vi.fn(),
  mockGetAllCollections: vi.fn(),
  mockGetCollectionCoverImages: vi.fn(),
  mockServableCovers: vi.fn(),
  mockGetCollectionById: vi.fn(),
}));

vi.mock('~/server/services/collection.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionService>()),
  getAllCollections: mockGetAllCollections,
  getCollectionCoverImages: mockGetCollectionCoverImages,
  getCollectionItemCount: vi.fn().mockResolvedValue([]),
  getContributorCount: vi.fn().mockResolvedValue([]),
  getCollectionById: mockGetCollectionById,
  upsertCollection: vi.fn().mockResolvedValue({
    id: 1,
    name: 'c',
    userId: 1,
    image: { id: 500, url: 'stored-cover-url', ingestion: 'Scanned', type: 'image' },
  }),
  checkUserOwnsCollectionAndItem: vi.fn().mockResolvedValue(true),
  getUserCollectionPermissionsById: mockPermissions,
}));

vi.mock('~/server/services/collection-collaborator.service', () => ({
  getCollectionRoster: vi.fn().mockResolvedValue([]),
}));

vi.mock('~/server/services/collection-cover-visibility', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withServableCovers: mockServableCovers,
  getServableCoverCollectionIds: mockServableIds,
}));

import {
  getAllCollectionsInfiniteHandler,
  getCollectionByIdHandler,
  upsertCollectionHandler,
} from '../collection.controller';

const VIEWER = { id: 4, isModerator: false };
const row = (id: number) => ({
  id,
  userId: 1,
  name: `c${id}`,
  metadata: {},
  image: { id: 100 + id, url: `cover-${id}`, nsfwLevel: 1, meta: null, tags: [] },
});

const servableOnly = (ids: number[]) => async (rows: ReturnType<typeof row>[]) =>
  rows.map((r) => (ids.includes(r.id) ? r : { ...r, image: null }));

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAllCollections.mockResolvedValue([row(1), row(2)]);
  mockGetCollectionCoverImages.mockResolvedValue([]);
});

const feed = () =>
  getAllCollectionsInfiniteHandler({
    input: { limit: 10 } as never,
    ctx: { user: VIEWER, features: {}, req: { headers: {} } } as never,
  });

describe('getAllCollectionsInfiniteHandler covers', () => {
  it('keeps every cover the viewer may see (control)', async () => {
    mockServableCovers.mockImplementation(servableOnly([1, 2]));
    const { items } = await feed();
    expect(items.map((i) => i.image?.id ?? null)).toEqual([101, 102]);
    expect(mockGetCollectionCoverImages).toHaveBeenCalledWith(
      expect.objectContaining({ collectionIds: [] })
    );
  });

  it('drops a cover the viewer may not see and falls back to item covers for it', async () => {
    mockServableCovers.mockImplementation(servableOnly([1]));
    const { items } = await feed();
    expect(items.map((i) => i.image?.id ?? null)).toEqual([101, null]);
    expect(mockServableCovers).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })],
      VIEWER
    );
    expect(mockGetCollectionCoverImages).toHaveBeenCalledWith(
      expect.objectContaining({ collectionIds: [2] })
    );
  });
});

describe('getCollectionByIdHandler', () => {
  const byId = async (manage: boolean) => {
    mockPermissions.mockResolvedValue({ read: true, manage });
    mockGetCollectionById.mockResolvedValue({ id: 1, image: null, coverHidden: true });
    return getCollectionByIdHandler({
      input: { id: 1 },
      ctx: { user: VIEWER, features: {}, req: { headers: {} } } as never,
    });
  };

  it("judges the cover for the signed-in viewer, so they keep their own image's cover", async () => {
    await byId(false);
    expect(mockGetCollectionById).toHaveBeenCalledWith({ input: { id: 1 }, viewer: VIEWER });
  });

  it('tells only an editor that a cover is hidden from them', async () => {
    expect((await byId(true)).collection?.coverHidden).toBe(true);
    expect((await byId(false)).collection?.coverHidden).toBe(false);
  });
});

describe('upsertCollectionHandler', () => {
  it('returns no cover when the stored cover is hidden from the editor', async () => {
    mockServableIds.mockResolvedValue(new Set());
    const result = await upsertCollectionHandler({
      input: { id: 1, name: 'c' } as never,
      ctx: { user: VIEWER } as never,
    });
    expect(result.image).toBeNull();
    expect(mockServableIds).toHaveBeenCalledTimes(1);
    expect(mockServableIds).toHaveBeenCalledWith(
      [{ collectionId: 1, collectionOwnerId: 1, imageId: 500 }],
      VIEWER
    );
  });

  it('returns the stored cover by id only, never its url', async () => {
    mockServableIds.mockResolvedValue(new Set([1]));
    const result = await upsertCollectionHandler({
      input: { id: 1, name: 'c' } as never,
      ctx: { user: VIEWER } as never,
    });
    expect(result.image).toEqual({ id: 500 });
    expect(JSON.stringify(result)).not.toContain('stored-cover-url');
  });
});

describe('collection reads on a scoped key or app token', () => {
  const MOD = { id: 4, isModerator: true };
  const scopedKey = {
    apiKeyId: 9,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 9 },
    tokenScope: 1n,
  };
  const appToken = {
    apiKeyId: 9,
    apiKeyType: 'Access',
    subject: { type: 'oauth', id: 'c' },
    tokenScope: 33554431n,
  };
  const fullKey = { ...scopedKey, tokenScope: 33554431n };
  const CASES = [
    ['a session', {}, true],
    ['a full-access key', fullKey, true],
    ['a scoped key', scopedKey, false],
    ['an app token', appToken, false],
  ] as const;
  const ctxOf = (credential: object) =>
    ({ user: MOD, features: {}, req: { headers: {} }, ...credential } as never);

  it.each(CASES)('judges getById as a moderator and owner only on %s', async (_l, cred, full) => {
    mockPermissions.mockResolvedValue({ read: true, manage: false });
    mockGetCollectionById.mockResolvedValue({ id: 1, image: null, coverHidden: false });
    await getCollectionByIdHandler({ input: { id: 1 }, ctx: ctxOf(cred) });
    expect(mockPermissions).toHaveBeenCalledWith(expect.objectContaining({ isModerator: full }));
    expect(mockGetCollectionById).toHaveBeenCalledWith({
      input: { id: 1 },
      viewer: full ? MOD : {},
    });
  });

  it.each(CASES)(
    'lists and judges feed covers as a moderator only on %s',
    async (_l, cred, full) => {
      mockServableCovers.mockImplementation(servableOnly([1, 2]));
      await getAllCollectionsInfiniteHandler({ input: { limit: 10 } as never, ctx: ctxOf(cred) });
      expect(mockGetAllCollections).toHaveBeenCalledWith(
        expect.objectContaining({ user: { ...MOD, isModerator: full } })
      );
      expect(mockServableCovers).toHaveBeenCalledWith(expect.any(Array), full ? MOD : undefined);
    }
  );

  it.each(CASES)('keeps a hidden cover through an edit on %s', async (_l, cred, full) => {
    mockServableIds.mockResolvedValue(new Set());
    await upsertCollectionHandler({
      input: { id: 1, name: 'c', image: null } as never,
      ctx: ctxOf(cred),
    });
    expect(vi.mocked(upsertCollectionService).mock.calls.at(-1)?.[0].coverViewer).toEqual(
      full ? undefined : {}
    );
  });
});

// Feed covers' `meta`: a session caller never gets it (the site's card reads none of it, and a
// ComfyUI workflow stored in it is most of the response). A bearer caller (API key, OAuth or app
// token) gets it, unless `generationDataRequiresLogin` withholds it from a signed-out viewer.
// Access policy: civitai/civitai#11617 (generationDataRequiresLogin)
describe('feed covers and meta', () => {
  const META = { prompt: 'a lighthouse at dusk', seed: 42 };
  const BEARER = {
    apiKeyId: 9,
    apiKeyType: 'User',
    subject: { type: 'apiKey', id: 9 },
    tokenScope: 1n,
  };
  const APP_TOKEN = {
    apiKeyId: 9,
    apiKeyType: 'Access',
    subject: { type: 'oauth', id: 'c' },
    tokenScope: 33554431n,
  };
  /**
   * `requestContext` is what auth recorded on `req.context` (nothing for a cookie session). The
   * credential fields are derived from it by `getRequestCredential`, as createContext does, so a
   * session ctx carries what a real one does (`tokenScope` = Full, no key fields).
   */
  const feedMeta = async (
    user: typeof VIEWER | undefined,
    flagOn: boolean,
    requestContext?: object
  ) => {
    mockGetAllCollections.mockResolvedValue([
      { ...row(1), image: { ...row(1).image, meta: { ...META } } },
      { ...row(2), image: null },
    ]);
    mockServableCovers.mockImplementation(async (rows: unknown[]) => rows);
    mockGetCollectionCoverImages.mockResolvedValue([
      { id: 2, image: { id: 900, url: 'item-cover', nsfwLevel: 1, meta: { ...META } }, src: 'x' },
    ]);
    const { items } = await getAllCollectionsInfiniteHandler({
      input: { limit: 10 } as never,
      ctx: {
        user,
        features: flagOn ? { generationDataRequiresLogin: true } : {},
        req: { headers: {} },
        ...getRequestCredential({ context: requestContext }),
      } as never,
    });
    return [items[0].image?.meta ?? null, ...items[1].images.map((i) => i.meta ?? null)];
  };
  /** What the handler asked the database for: the cover select's `meta`, the fallbacks' `withMeta`. */
  const reads = () => [
    mockGetAllCollections.mock.calls.at(-1)?.[0].select.image.select.meta,
    mockGetCollectionCoverImages.mock.calls.at(-1)?.[0].withMeta,
  ];

  it.each([
    ['signed in', VIEWER, false],
    ['signed out', undefined, false],
    ['signed out, flag on', undefined, true],
  ] as const)('a session caller (%s) reads no meta and gets none', async (_l, user, flagOn) => {
    expect(await feedMeta(user, flagOn)).toEqual([null, null]);
    expect(reads()).toEqual([false, false]);
  });

  // Invariant guards, not regression coverage: main already sent meta to every caller, so these
  // never failed before the fix. They pin that a bearer caller KEEPS meta now that sessions don't.
  it.each([
    ['a scoped key, flag off', BEARER, false],
    ['a scoped key, flag on', BEARER, true],
    ['an app token', APP_TOKEN, false],
  ] as const)('guard: a bearer caller (%s) keeps meta', async (_l, credential, flagOn) => {
    expect(await feedMeta(VIEWER, flagOn, credential)).toEqual([META, META]);
    expect(reads()).toEqual([true, true]);
  });
});
