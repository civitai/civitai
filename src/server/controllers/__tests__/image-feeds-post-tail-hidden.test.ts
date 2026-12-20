import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '~/server/createContext';
import type * as ImageService from '~/server/services/image.service';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

const { getAllImages, gallerySettings } = vi.hoisted(() => ({
  getAllImages: vi.fn(async () => ({
    items: [{ id: 21 }, { id: 22 }, { id: 23 }],
    nextCursor: undefined,
  })),
  gallerySettings: vi.fn(),
}));

vi.mock('~/server/services/image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageService>()),
  getAllImages,
}));
vi.mock('~/server/services/model.service', () => ({
  getHeldGalleryLevel: async () => undefined,
  getHeldLevelsByPost: async () => new Map(),
  isModelGalleryWithheld: async () => false,
  getGalleryPostIds: async (selector: { postIds?: number[] | null }) => ({
    postIds: selector.postIds,
  }),
  getGallerySettingsByModelId: gallerySettings,
}));

const { getInfiniteImagesHandler } = await import('~/server/controllers/image.controller');

const ctx = {
  user: { id: 7, isModerator: false },
  features: { imageIndexFeed: true, datapacketRead: false },
  req: { headers: {} },
  ip: '127.0.0.1',
} as unknown as Context;

const servedIds = async (selector: Record<string, unknown>) => {
  const input = { limit: 200, include: [], browsingLevel: allBrowsingLevelsFlag, ...selector };
  const result = await getInfiniteImagesHandler({ input: input as never, ctx });
  return result.items.map((item: { id: number }) => item.id);
};

const tail = { modelId: 1, modelVersionId: 10, postId: 100 };

beforeEach(() => {
  vi.clearAllMocks();
  gallerySettings.mockReset().mockResolvedValue({ hiddenImages: { 10: [22] } });
});

// A model gallery loads the rest of a post with getInfinite({ postId, modelId, modelVersionId })
// (usePostImagesWithTail). The gallery hides image 22 on version 10, so the tail must not serve it.
describe("image.getInfinite for a gallery post's tail", () => {
  it('drops the images the gallery hides on the version', async () => {
    expect(await servedIds(tail)).toEqual([21, 23]);
  });

  it("serves another version's hidden images", async () => {
    gallerySettings.mockResolvedValue({ hiddenImages: { 11: [22] } });
    expect(await servedIds(tail)).toEqual([21, 22, 23]);
  });

  it('serves a model with no gallery settings in full', async () => {
    gallerySettings.mockResolvedValue(null);
    expect(await servedIds(tail)).toEqual([21, 22, 23]);
  });

  // `hidden` here is the viewer's own Hide list (the owner's show-hidden view sends it): the gallery's
  // hidden images are what that view asks to see, so they must not be dropped from it.
  it("leaves the gallery's hidden images in a request for the viewer's hidden list", async () => {
    expect(await servedIds({ ...tail, hidden: true })).toEqual([21, 22, 23]);
    expect(gallerySettings).not.toHaveBeenCalled();
  });

  it('serves the tail unfiltered, not failed, when the gallery settings cannot be read', async () => {
    gallerySettings.mockRejectedValue(new Error('redis down'));
    expect(await servedIds(tail)).toEqual([21, 22, 23]);
  });

  it('serves a post asked for without the gallery in full', async () => {
    expect(await servedIds({ postId: 100 })).toEqual([21, 22, 23]);
    expect(gallerySettings).not.toHaveBeenCalled();
  });
});
