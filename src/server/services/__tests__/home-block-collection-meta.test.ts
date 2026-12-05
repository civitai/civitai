import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as CollectionService from '~/server/services/collection.service';
import { HomeBlockType } from '~/shared/utils/prisma/enums';

/**
 * A Collection or Featured Collections home block carries no image `meta` (prompt, settings) on its
 * cover, its image items or its article items' covers, for any viewer. Its content is one shared
 * cache entry and one edge-cached body for everyone, so it cannot depend on who asks, and
 * `generationDataRequiresLogin` withholds `meta` from a signed-out viewer. Everything else on those
 * images is kept.
 * Access policy: generationDataRequiresLogin (civitai/civitai#11617)
 */

const META = { prompt: 'a lighthouse at dusk', seed: 42 };

const { getCollectionById, getCollectionItems } = vi.hoisted(() => ({
  getCollectionById: vi.fn(),
  getCollectionItems: vi.fn(),
}));
vi.mock('~/server/services/collection.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionService>()),
  getCollectionById,
  getCollectionItemsByCollectionId: getCollectionItems,
}));
vi.mock('~/server/jobs/refresh-featured-collections-eligibility', () => ({
  getFeaturedCollectionsState: async () => null,
}));
vi.mock('~/server/services/featured-collections-rotation', () => ({
  takeFeaturedCollectionCycle: async (ids: number[]) => ids,
}));

const { getHomeBlockData } = await import('~/server/services/home-block.service');

const cover = { id: 1, url: 'cover-url', nsfwLevel: 1, meta: { ...META }, blockedFor: null };
const items = [
  { id: 11, type: 'image', data: { id: 2, url: 'image-url', meta: { ...META } } },
  {
    id: 12,
    type: 'article',
    data: {
      id: 3,
      title: 'An article',
      coverImage: { id: 4, url: 'article-url', meta: { ...META } },
    },
  },
  { id: 13, type: 'model', data: { id: 5, name: 'A model' } },
];

beforeEach(() => {
  vi.clearAllMocks();
  getCollectionById.mockImplementation(async ({ input }: { input: { id: number } }) => ({
    id: input.id,
    name: 'Picks',
    read: 'Public',
    image: { ...cover, meta: { ...META } },
  }));
  getCollectionItems.mockImplementation(async () => ({
    items: structuredClone(items),
    nextCursor: undefined,
  }));
});

const EXPECTED_ITEMS = [
  { id: 11, type: 'image', data: { id: 2, url: 'image-url', meta: null } },
  {
    id: 12,
    type: 'article',
    data: { id: 3, title: 'An article', coverImage: { id: 4, url: 'article-url', meta: null } },
  },
  { id: 13, type: 'model', data: { id: 5, name: 'A model' } },
];
const EXPECTED_COVER = { id: 1, url: 'cover-url', nsfwLevel: 1, meta: null, blockedFor: null };

describe('home block collection content and image meta', () => {
  it.each([
    ['signed out', undefined],
    ['signed in', { id: 9 }],
  ])('a Collection block (%s) carries no meta on its cover or items', async (_l, user) => {
    const block = await getHomeBlockData({
      user: user as never,
      input: {},
      homeBlock: {
        id: 1,
        type: HomeBlockType.Collection,
        metadata: { collection: { id: 70, limit: 8 } },
      },
    });
    const collection = (block as unknown as { collection: Record<string, unknown> }).collection;
    expect(collection.image).toEqual(EXPECTED_COVER);
    expect(collection.items).toEqual(EXPECTED_ITEMS);
    expect(collection.name).toBe('Picks');
  });

  it('a Featured Collections block carries no meta on its covers or items', async () => {
    const block = await getHomeBlockData({
      input: {},
      homeBlock: {
        id: 2,
        type: HomeBlockType.FeaturedCollections,
        metadata: { featuredCollections: { collectionIds: [70, 71] } },
      },
    });
    const picks = (
      block as unknown as {
        pickedCollections: { collection: { id: number; image: unknown }; items: unknown }[];
      }
    ).pickedCollections;
    expect(picks.map((p) => p.collection.id)).toEqual([70, 71]);
    for (const pick of picks) {
      expect(pick.collection.image).toEqual(EXPECTED_COVER);
      expect(pick.items).toEqual(EXPECTED_ITEMS);
    }
  });
});
