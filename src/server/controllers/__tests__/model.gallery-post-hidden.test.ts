import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { rowChangesBeforeLock } from '~/server/services/__tests__/model-row-lock.fake';
import { galleryRulesOf, passesGalleryRules } from '~/server/services/version-showcase.service';

const { mockBustGallerySettings } = vi.hoisted(() => ({ mockBustGallerySettings: vi.fn() }));
vi.mock('~/server/services/creator-gallery-hidden-users.service', () => ({
  bustModelGallerySettings: mockBustGallerySettings,
  getCreatorGalleryHiddenUserIds: vi.fn(),
}));

const { toggleGalleryPostHiddenHandler, updateGallerySettingsHandler } = await import(
  '../model.controller'
);

/**
 * A hidden post is stored as its post id. The gallery settings are public, so a stored list of the
 * post's image ids would name images the viewer cannot see; and an image held when the post was
 * hidden, then cleared, would not be in that list and would show again.
 */

const MODEL = 1;
const VERSION = 10;
const OWNER = 5;
const POST = 7;
const POST_IMAGES = [70, 71];
const OTHER_HIDDEN_IMAGE = 99;

const row = (gallerySettings: object | null) => ({
  id: MODEL,
  userId: OWNER,
  minor: false,
  sfwOnly: false,
  meta: null,
  gallerySettings,
});

let fake: ReturnType<typeof rowChangesBeforeLock>;
const stored = (gallerySettings: object | null) => {
  const model = row(gallerySettings);
  fake = rowChangesBeforeLock(model, model);
};
const writtenSettings = () =>
  fake.written().gallerySettings as {
    hiddenPosts?: Record<string, number[]>;
    hiddenImages?: Record<string, number[]>;
  };

const toggle = (hidden: boolean, userId = OWNER, isModerator = false) =>
  toggleGalleryPostHiddenHandler({
    input: { id: MODEL, modelVersionId: VERSION, postId: POST, hidden },
    ctx: { user: { id: userId, isModerator } } as never,
  });

beforeEach(() => {
  vi.clearAllMocks();
  mockBustGallerySettings.mockResolvedValue(undefined);
  dbMock.dbRead.modelVersion.findFirst.mockResolvedValue({ id: VERSION } as never);
  dbMock.dbRead.image.findMany.mockResolvedValue(POST_IMAGES.map((id) => ({ id })) as never);
  dbMock.dbWrite.model.update.mockImplementation((async ({ data }: { data: object }) => ({
    ...row(null),
    ...data,
  })) as never);
});

describe('toggleGalleryPostHiddenHandler', () => {
  it("stores the post id and none of the post's image ids", async () => {
    stored({ hiddenImages: { [VERSION]: [OTHER_HIDDEN_IMAGE] } });
    await toggle(true);
    const settings = writtenSettings();
    expect(settings.hiddenPosts).toEqual({ [VERSION]: [POST] });
    expect(settings.hiddenImages).toEqual({ [VERSION]: [OTHER_HIDDEN_IMAGE] });
    expect(mockBustGallerySettings).toHaveBeenCalledWith([MODEL]);
  });

  it('showing the post also shows its images hidden one at a time, and only those', async () => {
    stored({
      hiddenPosts: { [VERSION]: [POST] },
      hiddenImages: { [VERSION]: [POST_IMAGES[0], OTHER_HIDDEN_IMAGE] },
    });
    await toggle(false);
    const settings = writtenSettings();
    expect(settings.hiddenPosts).toEqual({ [VERSION]: [] });
    expect(settings.hiddenImages).toEqual({ [VERSION]: [OTHER_HIDDEN_IMAGE] });
  });

  it('refuses a user who does not own the model', async () => {
    stored({});
    await expect(toggle(true, OWNER + 1)).rejects.toThrow(/No model with id/);
    expect(fake.tx.model.update).not.toHaveBeenCalled();
  });

  it('lets a moderator hide a post on any model', async () => {
    stored({});
    await toggle(true, OWNER + 1, true);
    expect(writtenSettings().hiddenPosts).toEqual({ [VERSION]: [POST] });
  });

  it('refuses a version that is not on the model', async () => {
    dbMock.dbRead.modelVersion.findFirst.mockResolvedValue(null as never);
    await expect(toggle(true)).rejects.toThrow(/No version/);
  });
});

describe('updateGallerySettingsHandler', () => {
  // The gallery form saves the whole settings blob and never sends hiddenPosts.
  it('keeps the stored hidden posts', async () => {
    stored({ hiddenPosts: { [VERSION]: [POST] } });
    await updateGallerySettingsHandler({
      input: {
        id: MODEL,
        gallerySettings: {
          hiddenImages: {},
          hiddenUsers: [],
          hiddenTags: [],
          level: 31,
          pinnedPosts: {},
        },
      },
      ctx: { user: { id: OWNER, isModerator: false } } as never,
    } as never);
    expect(writtenSettings().hiddenPosts).toEqual({ [VERSION]: [POST] });
  });
});

describe('passesGalleryRules — a hidden post', () => {
  const rules = (hiddenPosts: number[]) =>
    galleryRulesOf({
      gallerySettings: { hiddenPosts: { [VERSION]: hiddenPosts } },
      modelMinor: false,
      modelSfwOnly: false,
    });
  // An image whose hold cleared after the post was hidden: its id was never stored anywhere.
  const clearedImage = { id: 72, postId: POST, userId: 3, nsfwLevel: 1, modelVersionId: VERSION };

  it('keeps out an image of the post that was not visible when the post was hidden', () => {
    expect(passesGalleryRules(rules([POST]), clearedImage)).toBe(false);
  });

  it('shows it again once the post is shown', () => {
    expect(passesGalleryRules(rules([]), clearedImage)).toBe(true);
  });
});

describe('toggleModel3DGalleryPostHidden', () => {
  const stored3d = (gallerySettings: object) =>
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({
      id: MODEL,
      userId: OWNER,
      gallerySettings,
    } as never);
  const toggle3d = async (hidden: boolean, userId = OWNER) => {
    const { toggleModel3DGalleryPostHidden } = await import('~/server/services/model3d.service');
    return toggleModel3DGalleryPostHidden({ input: { id: MODEL, postId: POST, hidden }, userId });
  };
  const written3d = () =>
    (dbMock.dbWrite.model3D.update.mock.calls[0][0] as { data: { gallerySettings: object } }).data
      .gallerySettings;

  it("stores the post id and none of the post's image ids", async () => {
    stored3d({ images: [OTHER_HIDDEN_IMAGE] });
    await toggle3d(true);
    expect(written3d()).toEqual({ images: [OTHER_HIDDEN_IMAGE], posts: [POST] });
  });

  it('showing the post also shows its images hidden one at a time, and only those', async () => {
    stored3d({ images: [POST_IMAGES[0], OTHER_HIDDEN_IMAGE], posts: [POST] });
    await toggle3d(false);
    expect(written3d()).toEqual({ images: [OTHER_HIDDEN_IMAGE], posts: [] });
  });

  it('refuses a user who does not own the model', async () => {
    stored3d({});
    await expect(toggle3d(true, OWNER + 1)).rejects.toThrow();
    expect(dbMock.dbWrite.model3D.update).not.toHaveBeenCalled();
  });
});
