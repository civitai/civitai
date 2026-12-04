import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CollectionService from '~/server/services/collection.service';

/**
 * `generationDataRequiresLogin` on the collection reads: while it is on, a signed-out viewer gets
 * cover images (the collection's own and the fallbacks taken from its items) without `meta`
 * (prompt, settings). Off, or signed in, unchanged.
 */

const {
  mockGetAllCollections,
  mockGetCollectionCoverImages,
  mockServableCovers,
  mockGetCollectionById,
  mockPermissions,
} = vi.hoisted(() => ({
  mockGetAllCollections: vi.fn(),
  mockGetCollectionCoverImages: vi.fn(),
  mockServableCovers: vi.fn(),
  mockGetCollectionById: vi.fn(),
  mockPermissions: vi.fn(),
}));

vi.mock('~/server/services/collection.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionService>()),
  getAllCollections: mockGetAllCollections,
  getCollectionCoverImages: mockGetCollectionCoverImages,
  getCollectionItemCount: vi.fn().mockResolvedValue([]),
  getContributorCount: vi.fn().mockResolvedValue([]),
  getCollectionById: mockGetCollectionById,
  getUserCollectionPermissionsById: mockPermissions,
}));
vi.mock('~/server/services/blocked-browsing-tags.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isCoverShownByBrowsingRules: vi.fn().mockResolvedValue(true),
}));
vi.mock('~/server/services/collection-collaborator.service', () => ({
  getCollectionRoster: vi.fn().mockResolvedValue([]),
}));
vi.mock('~/server/services/collection-cover-visibility', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withServableCovers: mockServableCovers,
}));

import {
  getAllCollectionsInfiniteHandler,
  getCollectionByIdHandler,
} from '../collection.controller';

const META = { prompt: 'a lighthouse at dusk', seed: 42 };
const VIEWER = { id: 4, isModerator: false };

const row = (id: number, withCover: boolean) => ({
  id,
  userId: 1,
  name: `c${id}`,
  metadata: {},
  image: withCover
    ? { id: 100 + id, url: `cover-${id}`, nsfwLevel: 1, meta: { ...META }, tags: [] }
    : null,
});

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAllCollections.mockResolvedValue([row(1, true), row(2, false)]);
  mockServableCovers.mockImplementation(async (rows: unknown[]) => rows);
  mockGetCollectionCoverImages.mockResolvedValue([
    { id: 2, image: { id: 900, url: 'item-cover', nsfwLevel: 1, meta: { ...META } }, src: 'x' },
  ]);
  mockPermissions.mockResolvedValue({ read: true, manage: false });
  mockGetCollectionById.mockImplementation(async () => ({
    id: 1,
    userId: 1,
    image: { id: 5, url: 'own-cover', nsfwLevel: 1, meta: { ...META }, tags: [] },
    coverHidden: false,
  }));
});

const ctxOf = (user: typeof VIEWER | undefined, flagOn: boolean) =>
  ({
    user,
    features: flagOn ? { generationDataRequiresLogin: true } : {},
    req: { headers: {} },
  } as never);

const cases = [
  ['ON, signed out', undefined, true, null],
  ['OFF, signed out', undefined, false, META],
  ['ON, signed in', VIEWER, true, META],
] as const;

describe('collection reads with generationDataRequiresLogin', () => {
  it.each(cases)('the feed, %s', async (_l, user, flagOn, meta) => {
    const { items } = await getAllCollectionsInfiniteHandler({
      input: { limit: 10 } as never,
      ctx: ctxOf(user, flagOn),
    });
    expect(items[0].image?.meta ?? null).toEqual(meta);
    expect(items[1].images.map((image) => image.meta ?? null)).toEqual([meta]);
  });

  it.each(cases)('getById, %s', async (_l, user, flagOn, meta) => {
    const { collection } = await getCollectionByIdHandler({
      input: { id: 1 },
      ctx: ctxOf(user, flagOn),
    });
    expect(collection?.image?.url).toBe('own-cover');
    expect(collection?.image?.meta ?? null).toEqual(meta);
  });
});
