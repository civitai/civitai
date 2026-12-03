import { describe, expect, it, vi } from 'vitest';
import type * as Caches from '~/server/redis/caches';

vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  userContentOverviewCache: { refresh: vi.fn() },
}));
import { dbMock } from '~/__tests__/mocks/db.mock';
import { BlockedReason, NsfwLevel } from '~/server/common/enums';
import { Model3DStatus } from '~/shared/utils/prisma/enums';

const { getModel3DById, getModel3DFeedItemsByIds, getModel3DRelatedPosts, unpublishModel3D } =
  await import('~/server/services/model3d.service');

// Blocked-level images stay with their uploader (civitai/civitai#9809).
const UPLOADER = 5;
const blockedImage = (blockedFor: string | null) => ({
  id: 1,
  url: 'u',
  userId: UPLOADER,
  nsfwLevel: NsfwLevel.Blocked,
  modelRestricted: false,
  blockedFor,
  needsReview: null,
});

const imagesFor = async (
  blockedFor: string | null,
  user: { id: number; isModerator?: boolean }
) => {
  dbMock.dbRead.model3D.findUnique.mockResolvedValue({
    id: 9,
    userId: UPLOADER,
    status: Model3DStatus.Published,
    deletedAt: null,
    thumbnailImage: blockedImage(blockedFor),
    sourceImage: blockedImage(blockedFor),
    tags: [],
  } as never);
  dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
  const model = await getModel3DById({ id: 9, user: user as never });
  return { thumbnail: model.thumbnailImage, source: model.sourceImage };
};

const blocks = [BlockedReason.CSAM, BlockedReason.Moderated, null];

describe('getModel3DById images rated Blocked', () => {
  it.each(blocks)('are withheld from a moderator (blockedFor %s)', async (blockedFor) => {
    expect(await imagesFor(blockedFor, { id: 6, isModerator: true })).toEqual({
      thumbnail: null,
      source: null,
    });
  });

  it('are kept for their uploader', async () => {
    expect((await imagesFor(null, { id: UPLOADER })).thumbnail).toEqual(blockedImage(null));
  });
});

// An image held for review, carrying server-owned metadata keys.
describe('getModel3DById images held by a rule', () => {
  const heldImage = {
    id: 2,
    url: 'u',
    userId: UPLOADER,
    nsfwLevel: NsfwLevel.PG,
    modelRestricted: false,
    ingestion: 'Scanned',
    blockedFor: null,
    needsReview: 'csam',
    metadata: { width: 1, ruleId: 'rule-csam-1', ruleReason: 'csam hold', blockPublishedAppId: 7 },
  };

  it.each([
    ['their uploader', { id: UPLOADER }, heldImage],
    ['a moderator', { id: 6, isModerator: true }, { ...heldImage, needsReview: 'minor' }],
  ])('reach %s with only that they are held', async (_who, user, image) => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      status: Model3DStatus.Published,
      deletedAt: null,
      thumbnailImage: image,
      sourceImage: image,
      tags: [],
    } as never);
    dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
    const model = await getModel3DById({ id: 9, user: user as never });

    expect(model.thumbnailImage).toMatchObject({ needsReview: 'review', metadata: { width: 1 } });
    expect(JSON.stringify([model.thumbnailImage, model.sourceImage])).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  const expectHeldOnly = (images: unknown) => {
    expect(JSON.stringify(images)).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
    expect(JSON.stringify(images)).toContain('"needsReview":"review"');
  };

  const modelWith = (image: typeof heldImage) =>
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      status: Model3DStatus.Published,
      deletedAt: null,
      thumbnailImage: image,
      sourceImage: image,
      tags: [],
    } as never);

  it.each([
    ['a stranger', { id: 6 }],
    ['a signed-out viewer', undefined],
  ])(
    '🔴 are withheld from %s under any hold, on the page and on a feed card',
    async (_who, user) => {
      // 'poi' is not owner-hidden: it fails if the rule narrows to the owner-hidden holds.
      for (const needsReview of ['csam', 'poi']) {
        const image = { ...heldImage, needsReview };
        modelWith(image);
        dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
        const model = await getModel3DById({ id: 9, user: user as never });
        expect([needsReview, model.thumbnailImage, model.sourceImage]).toEqual([
          needsReview,
          null,
          null,
        ]);

        dbMock.dbRead.model3D.findMany.mockResolvedValue([
          { id: 9, userId: UPLOADER, thumbnailImage: image, tags: [] },
        ] as never);
        const [card] = await getModel3DFeedItemsByIds({ ids: [9], user: user as never });
        expect([needsReview, card.thumbnailImage]).toEqual([needsReview, null]);
      }
    }
  );

  // Decision (Moderation Lead, 2026-12-03): one hold is its uploader's only; moderators review it on
  // the dedicated surfaces, not here. Every other hold reaches the uploader and moderators.
  it.each([
    ['csam', [true, false, false, false]],
    ['minor', [true, true, false, false]],
    ['poi', [true, true, false, false]],
    ['appeal', [true, true, false, false]],
  ] as const)(
    '🔴 a %s hold reaches [uploader, moderator, stranger, signed-out] as pinned',
    async (needsReview, expected) => {
      modelWith({ ...heldImage, needsReview } as typeof heldImage);
      dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
      const viewers = [{ id: UPLOADER }, { id: 6, isModerator: true }, { id: 6 }, undefined];
      const shown = [];
      for (const user of viewers) {
        const model = await getModel3DById({ id: 9, user: user as never });
        shown.push(model.thumbnailImage !== null && model.sourceImage !== null);
      }
      expect([needsReview, shown]).toEqual([needsReview, expected]);
    }
  );

  it('are shown to a stranger once no review holds them (control)', async () => {
    modelWith({ ...heldImage, needsReview: null as never });
    dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
    const model = await getModel3DById({ id: 9, user: { id: 6 } as never });
    expect(model.thumbnailImage).toMatchObject({ id: 2 });
    expect(model.sourceImage).toMatchObject({ id: 2 });
  });

  it('reach a feed card with only that they are held', async () => {
    dbMock.dbRead.model3D.findMany.mockResolvedValue([
      { id: 9, userId: UPLOADER, thumbnailImage: heldImage, tags: [] },
    ] as never);
    const [card] = await getModel3DFeedItemsByIds({ ids: [9], user: { id: UPLOADER } as never });
    expect(card.thumbnailImage).toMatchObject({ id: 2, metadata: { width: 1 } });
    expectHeldOnly(card.thumbnailImage);
  });

  it('reach a related post with only that they are held', async () => {
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({ id: 9, userId: UPLOADER } as never);
    dbMock.dbRead.post.findMany.mockResolvedValue([
      {
        id: 30,
        title: null,
        userId: UPLOADER,
        publishedAt: null,
        nsfwLevel: 1,
        user: {},
        images: [heldImage],
      },
    ] as never);
    const { items } = await getModel3DRelatedPosts({
      input: { model3dId: 9, limit: 10 } as never,
      user: { id: UPLOADER } as never,
    });
    expect(items[0].images[0]).toMatchObject({ id: 2, metadata: { width: 1 } });
    expectHeldOnly(items[0].images);
  });

  it('come back from a write with only that they are held', async () => {
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      status: Model3DStatus.Published,
      deletedAt: null,
    } as never);
    dbMock.dbWrite.model3D.update.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      thumbnailImage: heldImage,
      sourceImage: heldImage,
    } as never);
    const updated = await unpublishModel3D({
      input: { id: 9 } as never,
      user: { id: UPLOADER } as never,
    });
    expectHeldOnly([updated.thumbnailImage, updated.sourceImage]);
  });
});
