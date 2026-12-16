import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Caches from '~/server/redis/caches';

vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  userContentOverviewCache: { refresh: vi.fn() },
}));
import { dbMock } from '~/__tests__/mocks/db.mock';
import { BlockedReason, NsfwLevel } from '~/server/common/enums';
import { Model3DStatus } from '~/shared/utils/prisma/enums';

// The model itself is reachable by id; model3d-by-id-reachable.test.ts covers when it is not.
beforeEach(() => {
  dbMock.dbRead.model3D.findFirst.mockResolvedValue({ id: 9 } as never);
});

const {
  getModel3DById,
  getModel3DFeedItemsByIds,
  getModel3DRelatedPosts,
  toggleModel3DFlag,
  unpublishModel3D,
} = await import('~/server/services/model3d.service');

// Blocked-level images stay with their uploader (civitai/civitai#9809).
const UPLOADER = 5;
const blockedImage = (blockedFor: string | null) => ({
  id: 1,
  url: 'u',
  userId: UPLOADER,
  nsfwLevel: NsfwLevel.Blocked,
  modelRestricted: false,
  blockedFor,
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

// An image held for review, carrying server-owned metadata keys (civitai/civitai#11411).
describe('getModel3DById images held by a rule', () => {
  const heldImage = {
    id: 2,
    url: 'u',
    userId: UPLOADER,
    nsfwLevel: NsfwLevel.PG,
    modelRestricted: false,
    ingestion: 'Scanned',
    blockedFor: null,
    needsReview: 'minor',
    metadata: { width: 1, ruleId: 'rule-csam-1', ruleReason: 'csam hold', blockPublishedAppId: 7 },
  };

  const detail = (needsReview: string = heldImage.needsReview) =>
    dbMock.dbRead.model3D.findUnique.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      status: Model3DStatus.Published,
      deletedAt: null,
      thumbnailImage: { ...heldImage, needsReview },
      sourceImage: { ...heldImage, needsReview },
      tags: [],
    } as never);

  it('reach their uploader on a session or full key with only that they are held', async () => {
    detail();
    dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
    const model = await getModel3DById({ id: 9, user: { id: UPLOADER } as never, asOwner: true });

    expect(model.thumbnailImage).toMatchObject({ needsReview: 'review', metadata: { width: 1 } });
    expect(JSON.stringify([model.thumbnailImage, model.sourceImage])).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  it.each([
    ['their uploader on a scoped key or app token', { id: UPLOADER }, 'minor', false],
    ['their uploader on a session, for a csam hold', { id: UPLOADER }, 'csam', true],
    ['a moderator, for a csam hold', { id: 6, isModerator: true }, 'csam', false],
  ])('are withheld from %s', async (_who, user, hold, asOwner) => {
    detail(hold);
    dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
    const model = await getModel3DById({ id: 9, user: user as never, asOwner });
    expect([model.thumbnailImage, model.sourceImage]).toEqual([null, null]);
  });

  it('keep a minor hold, not a csam hold, for a moderator on a session or full key', async () => {
    const asModerator = async (needsReview: string) => {
      dbMock.dbRead.model3D.findUnique.mockResolvedValue({
        id: 9,
        userId: UPLOADER,
        status: Model3DStatus.Published,
        deletedAt: null,
        thumbnailImage: { ...heldImage, needsReview },
        sourceImage: null,
        tags: [],
      } as never);
      dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
      const model = await getModel3DById({
        id: 9,
        user: { id: 6, isModerator: true } as never,
        asModerator: true,
      });
      return model.thumbnailImage?.id ?? null;
    };
    expect(await asModerator('minor')).toBe(2);
    expect(await asModerator('csam')).toBeNull();
  });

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
        const model = await getModel3DById({ id: 9, user: user as never, asOwner: !!user });
        expect([needsReview, model.thumbnailImage, model.sourceImage]).toEqual([
          needsReview,
          null,
          null,
        ]);

        dbMock.dbRead.model3D.findMany.mockResolvedValue([
          { id: 9, userId: UPLOADER, thumbnailImage: image, tags: [] },
        ] as never);
        const [card] = await getModel3DFeedItemsByIds({
          ids: [9],
          user: user as never,
          asOwner: !!user,
        });
        expect([needsReview, card.thumbnailImage]).toEqual([needsReview, null]);
      }
    }
  );

  // Decision (civitai/civitai#11442, narrowed by civitai/civitai#12610): one hold reaches nobody
  // here, its uploader included; moderators review it on the dedicated surfaces. Every other hold
  // reaches the uploader and moderators.
  it.each([
    ['csam', [false, false, false, false, false]],
    ['minor', [true, true, false, false, false]],
    ['poi', [true, true, false, false, false]],
    ['appeal', [true, true, false, false, false]],
  ] as const)(
    '🔴 a %s hold reaches [uploader, moderator, moderator on an app token, stranger, signed-out] as pinned',
    async (needsReview, expected) => {
      modelWith({ ...heldImage, needsReview } as typeof heldImage);
      dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
      const moderator = { id: 6, isModerator: true };
      const viewers = [
        { user: { id: UPLOADER }, asOwner: true, asModerator: false },
        { user: moderator, asOwner: true, asModerator: true },
        { user: moderator, asOwner: false, asModerator: false },
        { user: { id: 6 }, asOwner: true, asModerator: false },
        { user: undefined, asOwner: false, asModerator: false },
      ];
      const shown = [];
      for (const { user, ...view } of viewers) {
        const model = await getModel3DById({ id: 9, user: user as never, ...view });
        shown.push(model.thumbnailImage !== null && model.sourceImage !== null);
      }
      expect([needsReview, shown]).toEqual([needsReview, expected]);
    }
  );

  it('are shown to a stranger once no review holds them (control)', async () => {
    modelWith({ ...heldImage, needsReview: null as never });
    dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
    const model = await getModel3DById({ id: 9, user: { id: 6 } as never, asOwner: true });
    expect(model.thumbnailImage).toMatchObject({ id: 2 });
    expect(model.sourceImage).toMatchObject({ id: 2 });
  });

  const expectHeldOnly = (images: unknown) => {
    expect(JSON.stringify(images)).not.toMatch(/csam|ruleId|ruleReason|blockPublishedAppId/i);
    expect(JSON.stringify(images)).toContain('"needsReview":"review"');
  };

  it('reach a feed card with only that they are held', async () => {
    dbMock.dbRead.model3D.findMany.mockResolvedValue([
      { id: 9, userId: UPLOADER, thumbnailImage: heldImage, tags: [] },
    ] as never);
    const [card] = await getModel3DFeedItemsByIds({
      ids: [9],
      user: { id: UPLOADER } as never,
      asOwner: true,
    });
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

  it("come back from a write as null without the owner's view", async () => {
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
      asOwner: false,
    });
    expect([updated.thumbnailImage, updated.sourceImage]).toEqual([null, null]);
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
      asOwner: true,
    });
    expectHeldOnly([updated.thumbnailImage, updated.sourceImage]);
  });
});

// civitai/civitai#11411.
describe("a moderator's write to another user's 3D model", () => {
  const returnedIds = async (needsReview: string) => {
    const held = {
      id: 2,
      url: 'u',
      userId: UPLOADER,
      nsfwLevel: NsfwLevel.PG,
      modelRestricted: false,
      blockedFor: null,
      needsReview,
      metadata: null,
    };
    dbMock.dbWrite.model3D.findUnique.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      lockedProperties: [],
      nsfw: false,
    } as never);
    dbMock.dbWrite.model3D.update.mockResolvedValue({
      id: 9,
      userId: UPLOADER,
      thumbnailImage: held,
      sourceImage: { ...held, id: 3 },
    } as never);
    const updated = await toggleModel3DFlag({
      id: 9,
      field: 'nsfw',
      user: { id: 6, isModerator: true } as never,
    });
    return [updated.thumbnailImage?.id ?? null, updated.sourceImage?.id ?? null];
  };

  it('returns its images under a minor hold, never under a csam hold', async () => {
    expect(await returnedIds('minor')).toEqual([2, 3]);
    expect(await returnedIds('csam')).toEqual([null, null]);
  });

  it('returns its images under every other hold (civitai/civitai#11442)', async () => {
    expect(await returnedIds('poi')).toEqual([2, 3]);
    expect(await returnedIds('appeal')).toEqual([2, 3]);
  });
});

describe.each(['getById', 'getInfinite'] as const)(
  'model3d.%s derives the owner and moderator views from the credential',
  (procedure) => {
    const thumbnailId = async (
      user: { id: number; isModerator: boolean },
      needsReview: string,
      appToken: boolean
    ) => {
      const { model3dRouter } = await import('~/server/routers/model3d.router');
      const { TokenScope } = await import('~/shared/constants/token-scope.constants');
      const row = {
        id: 9,
        userId: UPLOADER,
        status: Model3DStatus.Published,
        deletedAt: null,
        thumbnailImage: {
          id: 2,
          url: 'u',
          userId: UPLOADER,
          nsfwLevel: NsfwLevel.PG,
          modelRestricted: false,
          ingestion: 'Scanned',
          blockedFor: null,
          needsReview,
          metadata: null,
        },
        sourceImage: null,
        tags: [],
      };
      dbMock.dbRead.model3D.findUnique.mockResolvedValue(row as never);
      dbMock.dbRead.model3D.findMany.mockResolvedValue([row] as never);
      dbMock.dbRead.model3DReview.findUnique.mockResolvedValue(null as never);
      dbMock.dbRead.model3DReview.findMany.mockResolvedValue([] as never);
      const caller = model3dRouter.createCaller({
        user,
        acceptableOrigin: true,
        // A full-scope OAuth token: past the scope check, yet not a full user credential.
        tokenScope: TokenScope.Full,
        ...(appToken
          ? { apiKeyId: 9, subject: { type: 'oauth', id: 'client' } }
          : { apiKeyId: null }),
        req: { headers: { host: 'example.test' } },
        res: { setHeader: () => undefined },
        cache: { edgeTTL: 0 },
        features: { model3dFeed: true, trpcFlagGuardPerRequest: true },
        track: {},
      } as never);
      const model =
        procedure === 'getById'
          ? await caller.getById({ id: 9 })
          : (await caller.getInfinite({ limit: 10 } as never)).items[0];
      return model.thumbnailImage?.id ?? null;
    };

    it('serves the uploader their held image on a session, not on an app token, and never a csam-held one', async () => {
      const uploader = { id: UPLOADER, isModerator: false };
      expect(await thumbnailId(uploader, 'minor', false)).toBe(2);
      expect(await thumbnailId(uploader, 'minor', true)).toBeNull();
      expect(await thumbnailId(uploader, 'csam', false)).toBeNull();
    });

    it('keeps a minor hold for a moderator on a session, not on an app token', async () => {
      const moderator = { id: 6, isModerator: true };
      expect(await thumbnailId(moderator, 'minor', false)).toBe(2);
      expect(await thumbnailId(moderator, 'minor', true)).toBeNull();
    });

    it('keeps every hold but one for a moderator on a session, none on an app token', async () => {
      const moderator = { id: 6, isModerator: true };
      for (const needsReview of ['poi', 'appeal', 'csam']) {
        const onSession = await thumbnailId(moderator, needsReview, false);
        const onAppToken = await thumbnailId(moderator, needsReview, true);
        expect([needsReview, onSession, onAppToken]).toEqual([
          needsReview,
          needsReview === 'csam' ? null : 2,
          null,
        ]);
      }
    });
  }
);
