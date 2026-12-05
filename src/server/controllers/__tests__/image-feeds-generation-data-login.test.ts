import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as ImageService from '~/server/services/image.service';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

/**
 * `generationDataRequiresLogin`: while it is on, a signed-out caller of image.getInfinite or
 * image.getImagesAsPostsInfinite that asks for `include: ['metaSelect']` (each image's full `meta`)
 * gets the feed without it: the reads are asked without `metaSelect`, every other `include` kept.
 * Signed in, or with the flag off, the reads are asked exactly as requested.
 * Access policy: generationDataRequiresLogin (civitai/civitai#11617)
 */
const { fetches } = vi.hoisted(() => ({
  fetches: vi.fn(async () => ({ items: [], nextCursor: undefined })),
}));

vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getAllImages: fetches,
  getAllImagesIndex: fetches,
  filterPinnedImagesToVersion: async (images: unknown[]) => images,
}));
vi.mock('~/server/services/model.service', () => ({
  getGallerySettingsByModelId: async () => null,
  getHeldGalleryLevel: async () => undefined,
  isModelGalleryWithheld: async () => false,
  getHeldLevelsByPost: async () => new Map(),
  getGalleryPostIds: async (selector: { postIds?: number[] | null }) => ({
    postIds: selector.postIds,
  }),
}));
vi.mock('~/server/services/promotion.service', () => ({
  getSponsoredGalleryPost: async () => undefined,
}));

const { getInfiniteImagesHandler, getImagesAsPostsInfiniteHandler } = await import(
  '~/server/controllers/image.controller'
);

const VIEWER = { id: 7 };
const REQUESTED = ['cosmetics', 'metaSelect', 'tags'];

const handlers = [
  ['image.getInfinite', getInfiniteImagesHandler],
  ['image.getImagesAsPostsInfinite', getImagesAsPostsInfiniteHandler],
] as const;

// The `include` every read was asked with, minus what the handler always adds.
async function includesRead(
  handler: (typeof handlers)[number][1],
  user: typeof VIEWER | undefined,
  flagOn: boolean,
  imageIndexFeed: boolean
) {
  await handler({
    input: {
      limit: 10,
      include: [...REQUESTED],
      browsingLevel: allBrowsingLevelsFlag,
    } as never,
    ctx: {
      user,
      features: { imageIndexFeed, ...(flagOn ? { generationDataRequiresLogin: true } : {}) },
      req: { headers: { host: 'example.test' } },
      ip: '127.0.0.1',
    } as never,
  });
  const calls = fetches.mock.calls.map((c) => (c as unknown as [{ include: string[] }])[0]);
  // At least one read is reached, or the assertions below prove nothing.
  expect(calls.length).toBeGreaterThan(0);
  return calls.map((call) =>
    call.include.filter((value) => value !== 'tagIds' && value !== 'profilePictures')
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.resourceReview.findMany.mockResolvedValue([] as never);
});

describe.each(handlers)('%s and generationDataRequiresLogin', (_name, handler) => {
  describe.each([true, false])('index feed: %s', (imageIndexFeed) => {
    it('ON, signed out: every read is asked without metaSelect', async () => {
      for (const include of await includesRead(handler, undefined, true, imageIndexFeed))
        expect(include).toEqual(['cosmetics', 'tags']);
    });

    it.each([
      ['OFF, signed out', undefined, false],
      ['ON, signed in', VIEWER, true],
    ] as const)('%s: every read is asked with metaSelect', async (_l, user, flagOn) => {
      for (const include of await includesRead(handler, user, flagOn, imageIndexFeed))
        expect(include).toEqual(['cosmetics', 'metaSelect', 'tags']);
    });
  });
});
