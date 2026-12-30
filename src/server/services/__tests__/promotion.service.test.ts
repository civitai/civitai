import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Caches from '~/server/redis/caches';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';
import { placementSpaceSchema } from '~/server/schema/placement.schema';
import {
  createGalleryPromotionSchema,
  createModelPromotionSchema,
} from '~/server/schema/promotion.schema';

/** Every quantity distinct, so a value reaching the wrong place cannot pass by colliding. */
const OWNER = 41;
const PLACER = 52;
const STRANGER = 63;
const HOST_MODEL = 74;
const PROMOTED_MODEL = 85;
const PLACEMENT = 96;
const POST = 107;
const HOST_VERSION = 118;
const DAILY_PRICE = 70;

const holdPlacementEscrow = vi.fn();
const settlePlacement = vi.fn();
const isPlacementEscrowFunded = vi.fn();
// Stubbed rather than spread: the real module loads the buzz service graph, which
// is what this file mocks the escrow to keep out. Same as the remix gallery suite.
vi.mock('~/server/services/placement-escrow.service', () => ({
  holdPlacementEscrow,
  settlePlacement,
  isPlacementEscrowFunded,
}));

const assertCanPlace = vi.fn(async () => undefined);
vi.mock('~/server/services/placement-moderation.service', () => ({ assertCanPlace }));

const resolvePlacementSpaceFor = vi.fn();
vi.mock('~/server/services/placement-space.service', () => ({ resolvePlacementSpaceFor }));

vi.mock('~/server/services/placement.service', () => ({
  // The real accessor refuses promotion surfaces; a quote that asked it would
  // be reading a second, different rate.
  getPlacementConfig: async () => ({
    declineFeeRate: () => {
      throw new Error('promotion asked the operator config for its decline rate');
    },
  }),
}));

vi.mock('~/server/services/creator-gallery-hidden-users.service', () => ({
  getCreatorGalleryHiddenUserIds: async () => [],
}));

const fetchImageTagIds = vi.fn(async (): Promise<Record<number, unknown>> => ({}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  tagIdsForImagesCache: { fetch: fetchImageTagIds },
}));

const {
  actOnPromotion,
  createGalleryPromotion,
  createModelPromotion,
  getModelPromotionOffer,
  getPromotableModels,
  getSponsoredModels,
  hostPromotionLevel,
} = await import('~/server/services/promotion.service');

const hostModel = {
  id: HOST_MODEL,
  userId: OWNER,
  nsfwLevel: NsfwLevel.PG,
  poi: false,
  minor: false,
  sfwOnly: false,
  status: 'Published',
  mode: null,
  availability: 'Public',
  deletedAt: null,
  gallerySettings: null,
};
const promotedModel = { ...hostModel, id: PROMOTED_MODEL, userId: PLACER };
/** The host page as it is now; a case changes it to break exactly one thing. */
let hostRow: typeof hostModel & Record<string, unknown> = { ...hostModel };
/** A host that capped its gallery at PG and R, so a default level cannot pass for it. */
const CAPPED = NsfwLevel.PG | NsfwLevel.R;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The viewer's flags. Sparse, as at runtime, so `{}` is the flag absent. */
const ON = { sponsoredModelSlots: true };
const BOTH = { ...ON, creatorPromotions: true };

const cleanImage = (id: number) => ({
  id,
  nsfwLevel: NsfwLevel.PG,
  ingestion: 'Scanned',
  nsfwLevelLocked: false,
  needsReview: null,
  minor: false,
  acceptableMinor: false,
  poi: false,
  tosViolation: false,
});

/** The post as it is when the host reviews it: image 12 was added after purchase. */
let postImages = [cleanImage(11), cleanImage(12)];

const pendingGallery = {
  id: PLACEMENT,
  surface: 'galleryPromotion',
  targetId: HOST_MODEL,
  ownerId: OWNER,
  placerId: PLACER,
  status: 'pending',
  amount: DAILY_PRICE * 3,
  data: { postId: POST, days: 3, modelVersionIds: [HOST_VERSION], imageIds: [11] },
};

beforeEach(() => {
  vi.clearAllMocks();
  postImages = [cleanImage(11), cleanImage(12)];
  hostRow = { ...hostModel };
  dbMock.dbRead.model.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === HOST_MODEL ? hostRow : where.id === PROMOTED_MODEL ? promotedModel : null
  );
  settlePlacement.mockResolvedValue({ settled: true });
  isPlacementEscrowFunded.mockResolvedValue(true);
  holdPlacementEscrow.mockResolvedValue({ fee: 63, principal: 147 });

  dbMock.dbWrite.model.findUnique.mockImplementation(async ({ where }: { where: { id: number } }) =>
    where.id === HOST_MODEL ? hostRow : where.id === PROMOTED_MODEL ? promotedModel : null
  );
  dbMock.dbWrite.post.findUnique.mockResolvedValue({
    id: POST,
    userId: PLACER,
    publishedAt: new Date('2026-09-01'),
    tosViolation: false,
  });
  // In call order: the post's images, then which host versions made them.
  dbMock.dbWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
    strings.join('').includes('ImageResourceNew') ? [{ modelVersionId: HOST_VERSION }] : postImages
  );
  dbMock.dbWrite.placement.findUnique.mockResolvedValue(pendingGallery);
  dbMock.dbWrite.placement.updateMany.mockResolvedValue({ count: 1 });
  dbMock.dbWrite.placement.findMany.mockResolvedValue([]);
  dbMock.dbWrite.placement.count.mockResolvedValue(0);
  dbMock.dbWrite.placement.create.mockResolvedValue({ id: PLACEMENT });
  resolvePlacementSpaceFor.mockResolvedValue({
    ownerId: OWNER,
    mode: 'review',
    price: DAILY_PRICE,
    hostDeclineFeePercent: HOST_DECLINE_PERCENT,
    declineFeeRate: HOST_DECLINE_PERCENT / 100,
  });
});

// Not the surface default (0) nor the sticker 30%, so a hold sized by either
// reads as a wrong number rather than passing by coincidence.
const HOST_DECLINE_PERCENT = 20;

describe('actOnPromotion', () => {
  it('refuses anyone but the page owner, and moves no money', async () => {
    await expect(
      actOnPromotion({
        placementId: PLACEMENT,
        action: 'approve',
        userId: STRANGER,
        features: BOTH,
      })
    ).rejects.toThrow('not on your page');
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  it('refuses a promotion that is no longer pending', async () => {
    dbMock.dbWrite.placement.findUnique.mockResolvedValue({
      ...pendingGallery,
      status: 'approved',
    });
    await expect(
      actOnPromotion({ placementId: PLACEMENT, action: 'decline', userId: OWNER, features: BOTH })
    ).rejects.toThrow('already approved');
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  // The row is visible before its hold lands. Paying the host then would pay
  // out of an escrow that holds nothing.
  it('refuses to accept before the buyer’s escrow is receipted', async () => {
    isPlacementEscrowFunded.mockResolvedValue(false);
    await expect(
      actOnPromotion({ placementId: PLACEMENT, action: 'approve', userId: OWNER, features: BOTH })
    ).rejects.toThrow('still processing');
    expect(isPlacementEscrowFunded).toHaveBeenCalledWith({
      placementId: PLACEMENT,
      amount: DAILY_PRICE * 3,
    });
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  describe('with a fixed clock', () => {
    const NOW = new Date('2026-10-01T12:00:00.000Z');
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
    });
    afterEach(() => vi.useRealTimers());

    it('freezes the host model cap and the run end, for a model promotion too', async () => {
      hostRow = { ...hostModel, gallerySettings: { level: CAPPED } };
      dbMock.dbWrite.placement.findUnique.mockResolvedValue({
        ...pendingGallery,
        surface: 'modelPromotion',
        amount: DAILY_PRICE,
        data: { modelId: PROMOTED_MODEL, days: 1 },
      });
      await actOnPromotion({
        placementId: PLACEMENT,
        action: 'approve',
        userId: OWNER,
        features: BOTH,
      });

      expect(dbMock.dbWrite.placement.updateMany).toHaveBeenCalledWith({
        where: { id: PLACEMENT, status: 'pending' },
        data: {
          data: {
            modelId: PROMOTED_MODEL,
            days: 1,
            acceptedLevel: CAPPED,
            endsAt: new Date(NOW.getTime() + DAY_MS).toISOString(),
          },
        },
      });
    });
  });

  it('refuses to accept a model promotion whose model is now rated above the page', async () => {
    hostRow = { ...hostModel, gallerySettings: { level: NsfwLevel.PG } };
    dbMock.dbWrite.placement.findUnique.mockResolvedValue({
      ...pendingGallery,
      surface: 'modelPromotion',
      amount: DAILY_PRICE,
      data: { modelId: PROMOTED_MODEL, days: 1 },
    });
    dbMock.dbWrite.model.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) =>
        where.id === HOST_MODEL ? hostRow : { ...promotedModel, nsfwLevel: NsfwLevel.R }
    );
    await expect(
      actOnPromotion({ placementId: PLACEMENT, action: 'approve', userId: OWNER, features: BOTH })
    ).rejects.toThrow('rated above');
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  it('records the images the host accepted', async () => {
    await actOnPromotion({
      placementId: PLACEMENT,
      action: 'approve',
      userId: OWNER,
      features: BOTH,
    });

    expect(dbMock.dbWrite.placement.updateMany).toHaveBeenCalledTimes(1);
    const written = dbMock.dbWrite.placement.updateMany.mock.calls[0][0] as {
      data: { data: Record<string, unknown> };
    };
    expect(written.data.data.imageIds).toEqual([11, 12]);
    expect(settlePlacement).toHaveBeenCalledTimes(1);
    expect(settlePlacement).toHaveBeenCalledWith({
      placementId: PLACEMENT,
      action: 'approve',
      actorId: OWNER,
    });
  });

  it('re-checks the post at accept, refusing one that changed since purchase', async () => {
    postImages = [cleanImage(11), { ...cleanImage(12), acceptableMinor: true }];
    await expect(
      actOnPromotion({ placementId: PLACEMENT, action: 'approve', userId: OWNER, features: BOTH })
    ).rejects.toThrow('cannot be promoted');
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  it('declines without re-checking the post or the escrow', async () => {
    postImages = [{ ...cleanImage(11), minor: true }];
    await actOnPromotion({
      placementId: PLACEMENT,
      action: 'decline',
      userId: OWNER,
      features: BOTH,
    });
    expect(isPlacementEscrowFunded).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.placement.updateMany).not.toHaveBeenCalled();
    expect(settlePlacement).toHaveBeenCalledTimes(1);
    expect(settlePlacement).toHaveBeenCalledWith({
      placementId: PLACEMENT,
      action: 'decline',
      actorId: OWNER,
    });
  });
});

describe('createGalleryPromotion', () => {
  const buy = () =>
    createGalleryPromotion({
      placerId: PLACER,
      modelId: HOST_MODEL,
      postId: POST,
      days: 3,
      expectedPrice: DAILY_PRICE,
      expectedDeclineFeePercent: HOST_DECLINE_PERCENT,
      spendType: 'green',
    });

  it('writes the post, the host versions it used and its images', async () => {
    await buy();
    expect(dbMock.dbWrite.placement.create).toHaveBeenCalledTimes(1);
    expect(dbMock.dbWrite.placement.create.mock.calls[0][0]).toMatchObject({
      data: {
        surface: 'galleryPromotion',
        targetType: 'model',
        targetId: HOST_MODEL,
        ownerId: OWNER,
        placerId: PLACER,
        amount: DAILY_PRICE * 3,
        status: 'pending',
        data: { postId: POST, days: 3, modelVersionIds: [HOST_VERSION], imageIds: [11, 12] },
      },
    });
  });

  it.each([
    ['unreviewed', { ingestion: 'Pending' }],
    ['held for review', { needsReview: 'poi' }],
    ['flagged minor', { minor: true }],
    ['marked an acceptable minor', { acceptableMinor: true }],
    ['a real person', { poi: true }],
    ['a ToS violation', { tosViolation: true }],
    [
      'an errored scan only Knights rated',
      { ingestion: 'Error', nsfwLevelLocked: true, nsfwLevelReason: 'Knights Vote' },
    ],
    ['case 1', { ingestion: 'Error', nsfwLevelLocked: true, blockedFor: 'moderated' }],
  ])('refuses a post with an image that is %s', async (_label, change) => {
    postImages = [cleanImage(11), { ...cleanImage(12), ...change }];
    await expect(buy()).rejects.toThrow('cannot be promoted');
    expect(dbMock.dbWrite.placement.create).not.toHaveBeenCalled();
  });

  it('case 2', async () => {
    // Hands back only the columns the image query names, as the database does.
    const marked = {
      ...cleanImage(12),
      ingestion: 'Error',
      nsfwLevelLocked: true,
      blockedFor: 'moderated',
    };
    dbMock.dbWrite.$queryRaw.mockImplementation((async (strings: TemplateStringsArray) => {
      const text = strings.join('');
      if (text.includes('ImageResourceNew')) return [{ modelVersionId: HOST_VERSION }];
      const named = (key: string) =>
        text.includes(`"${key}"`) || text.includes(`i.${key}`) || text.includes(`AS ${key}`);
      return [cleanImage(11), marked].map((row) =>
        Object.fromEntries(Object.entries(row).filter(([key]) => named(key)))
      );
    }) as never);
    await expect(buy()).rejects.toThrow('cannot be promoted');
  });

  // The host-hidden-tag refusal is judged at purchase and accept, never while the run serves, so it
  // must not read a tag list another process's L1 may still hold from before a tag edit.
  it("reads the images' tags past this process's L1", async () => {
    await buy();
    expect(fetchImageTagIds).toHaveBeenCalledTimes(1);
    expect(fetchImageTagIds).toHaveBeenCalledWith([11, 12], { bypassLocal: true });
  });

  it('accepts a stalled scan a moderator rated, as the rest of the site does', async () => {
    postImages = [{ ...cleanImage(11), ingestion: 'Pending', nsfwLevelLocked: true }];
    await expect(buy()).resolves.toEqual({ id: PLACEMENT });
  });

  it('holds the daily price for every day of the run', async () => {
    await buy();
    expect(holdPlacementEscrow).toHaveBeenCalledTimes(1);
    expect(holdPlacementEscrow).toHaveBeenCalledWith({
      placementId: PLACEMENT,
      placerId: PLACER,
      surface: 'galleryPromotion',
      amount: DAILY_PRICE * 3,
      declineFeeRate: HOST_DECLINE_PERCENT / 100,
      spendType: 'green',
    });
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  it('expires the row when the hold fails, and surfaces the hold’s error', async () => {
    holdPlacementEscrow.mockRejectedValue(new Error('insufficient funds'));
    await expect(buy()).rejects.toThrow('insufficient funds');
    expect(settlePlacement).toHaveBeenCalledTimes(1);
    expect(settlePlacement).toHaveBeenCalledWith({ placementId: PLACEMENT, action: 'expire' });
  });

  it('still surfaces the hold’s error when the compensating expire also fails', async () => {
    holdPlacementEscrow.mockRejectedValue(new Error('insufficient funds'));
    settlePlacement.mockRejectedValue(new Error('db down'));
    await expect(buy()).rejects.toThrow('insufficient funds');
  });

  it('looks for the same post on the same page', async () => {
    await buy();
    expect(dbMock.dbWrite.placement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          surface: 'galleryPromotion',
          targetId: HOST_MODEL,
          data: { path: ['postId'], equals: POST },
        }),
      })
    );
  });

  it('refuses a price that moved while the buyer was deciding', async () => {
    resolvePlacementSpaceFor.mockResolvedValue({ ownerId: OWNER, mode: 'review', price: 90 });
    await expect(buy()).rejects.toThrow('price changed');
    expect(dbMock.dbWrite.placement.create).not.toHaveBeenCalled();
  });

  it('refuses a decline fee that moved while the buyer was deciding', async () => {
    resolvePlacementSpaceFor.mockResolvedValue({
      ownerId: OWNER,
      mode: 'review',
      price: DAILY_PRICE,
      hostDeclineFeePercent: 25,
      declineFeeRate: 0.25,
    });
    await expect(buy()).rejects.toThrow('decline fee changed to 25%');
    expect(dbMock.dbWrite.placement.create).not.toHaveBeenCalled();
    expect(holdPlacementEscrow).not.toHaveBeenCalled();
  });

  // 🔴 Required on purpose, unlike `expectedPrice`. A caller that omits it would
  // be held to a fee it was never shown. Pinned at a 0% host, where an optional
  // check mirrored from the price one (`expected != null && ...`) would let the
  // purchase through.
  it('refuses a purchase that does not say what decline fee it was shown', async () => {
    resolvePlacementSpaceFor.mockResolvedValue({
      ownerId: OWNER,
      mode: 'review',
      price: DAILY_PRICE,
      hostDeclineFeePercent: 0,
      declineFeeRate: 0,
    });
    await expect(
      createGalleryPromotion({
        placerId: PLACER,
        modelId: HOST_MODEL,
        postId: POST,
        days: 3,
        expectedPrice: DAILY_PRICE,
        spendType: 'green',
      } as unknown as Parameters<typeof createGalleryPromotion>[0])
    ).rejects.toThrow('decline fee changed');
    expect(dbMock.dbWrite.placement.create).not.toHaveBeenCalled();
  });
});

describe('the checkout quote', () => {
  const offer = () => getModelPromotionOffer({ modelId: HOST_MODEL, placerId: PLACER });

  it('quotes the host percent and what it keeps for each run length', async () => {
    expect(await offer()).toMatchObject({
      open: true,
      dailyPrice: DAILY_PRICE,
      declineFeePercent: HOST_DECLINE_PERCENT,
      declineFees: { 1: 14, 3: 42, 7: 98 },
    });
  });

  it('quotes nothing kept for a 0% host', async () => {
    resolvePlacementSpaceFor.mockResolvedValue({
      ownerId: OWNER,
      mode: 'review',
      price: DAILY_PRICE,
      hostDeclineFeePercent: 0,
      declineFeeRate: 0,
    });
    expect(await offer()).toMatchObject({
      open: true,
      declineFeePercent: 0,
      declineFees: { 1: 0, 3: 0, 7: 0 },
    });
  });
});

describe('createModelPromotion', () => {
  it('holds at the host rate the buyer was shown', async () => {
    await createModelPromotion({
      placerId: PLACER,
      modelId: HOST_MODEL,
      promotedModelId: PROMOTED_MODEL,
      days: 7,
      expectedPrice: DAILY_PRICE,
      expectedDeclineFeePercent: HOST_DECLINE_PERCENT,
      spendType: 'green',
    });
    expect(holdPlacementEscrow).toHaveBeenCalledTimes(1);
    expect(holdPlacementEscrow).toHaveBeenCalledWith({
      placementId: PLACEMENT,
      placerId: PLACER,
      surface: 'modelPromotion',
      amount: DAILY_PRICE * 7,
      declineFeeRate: HOST_DECLINE_PERCENT / 100,
      spendType: 'green',
    });
  });
});

describe('one promotion of a thing per page', () => {
  const buy = () =>
    createModelPromotion({
      placerId: PLACER,
      modelId: HOST_MODEL,
      promotedModelId: PROMOTED_MODEL,
      days: 1,
      expectedDeclineFeePercent: HOST_DECLINE_PERCENT,
      spendType: 'green',
    });

  // A mocked findMany ignores `where`, so the JSON path filter is not exercised
  // here; this pins what counts as blocking among the rows it returns.
  it('is blocked by a pending one', async () => {
    dbMock.dbWrite.placement.findMany.mockResolvedValue([
      { status: 'pending', resolvedAt: null, data: { modelId: PROMOTED_MODEL, days: 1 } },
    ]);
    await expect(buy()).rejects.toThrow('already promoted');
    expect(dbMock.dbWrite.placement.create).not.toHaveBeenCalled();
  });

  it('looks for the same promoted model on the same page', async () => {
    await buy();
    expect(dbMock.dbWrite.placement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          surface: 'modelPromotion',
          targetType: 'model',
          targetId: HOST_MODEL,
          status: { in: ['pending', 'approved'] },
          data: { path: ['modelId'], equals: PROMOTED_MODEL },
        },
      })
    );
  });

  it('is blocked by a live one and not by one that has ended', async () => {
    dbMock.dbWrite.placement.findMany.mockResolvedValue([
      { status: 'approved', resolvedAt: new Date(), data: { modelId: PROMOTED_MODEL, days: 1 } },
    ]);
    await expect(buy()).rejects.toThrow('already promoted');

    dbMock.dbWrite.placement.findMany.mockResolvedValue([
      {
        status: 'approved',
        resolvedAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
        data: { modelId: PROMOTED_MODEL, days: 1 },
      },
    ]);
    await expect(buy()).resolves.toEqual({ id: PLACEMENT });
  });
});

describe('hostPromotionLevel', () => {
  it('holds a minor or SFW-only model to PG/PG-13 whatever its gallery allows', () => {
    const gallerySettings = { level: allBrowsingLevelsFlag };
    expect(hostPromotionLevel({ minor: true, sfwOnly: false, gallerySettings })).toBe(
      sfwBrowsingLevelsFlag
    );
    expect(hostPromotionLevel({ minor: false, sfwOnly: true, gallerySettings })).toBe(
      sfwBrowsingLevelsFlag
    );
  });

  it("is the gallery's level cap, or every level when the host set none", () => {
    expect(
      hostPromotionLevel({
        minor: false,
        sfwOnly: false,
        gallerySettings: { level: NsfwLevel.PG | NsfwLevel.R },
      })
    ).toBe(NsfwLevel.PG | NsfwLevel.R);
    expect(hostPromotionLevel({ minor: false, sfwOnly: false, gallerySettings: null })).toBe(
      allBrowsingLevelsFlag
    );
  });
});

describe('answering with the surface closed', () => {
  const answer = (action: 'approve' | 'decline', features: Record<string, boolean>) =>
    actOnPromotion({ placementId: PLACEMENT, action, userId: OWNER, features });

  beforeEach(() => {
    dbMock.dbWrite.placement.findUnique.mockResolvedValue({
      id: PLACEMENT,
      surface: 'modelPromotion',
      targetId: HOST_MODEL,
      ownerId: OWNER,
      placerId: PLACER,
      status: 'pending',
      amount: 100,
      data: { modelId: PROMOTED_MODEL, days: 1 },
    });
  });

  it('refuses to accept a model slot on the gallery flag alone', async () => {
    await expect(answer('approve', { creatorPromotions: true })).rejects.toThrow(
      'not available yet'
    );
    expect(settlePlacement).not.toHaveBeenCalled();
  });

  it('still declines it', async () => {
    await answer('decline', { creatorPromotions: true });
    expect(settlePlacement).toHaveBeenCalledTimes(1);
  });
});

describe('getSponsoredModels', () => {
  it('serves a live run at the frozen cap and the host page lock as it is now', async () => {
    hostRow = { ...hostModel, sfwOnly: true };
    dbMock.dbRead.placement.findMany.mockResolvedValue([
      {
        id: PLACEMENT,
        placerId: PLACER,
        resolvedAt: new Date(Date.now() - 60_000),
        data: {
          modelId: PROMOTED_MODEL,
          days: 1,
          acceptedLevel: CAPPED,
          endsAt: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    ]);
    await expect(getSponsoredModels({ modelId: HOST_MODEL, features: ON })).resolves.toEqual([
      {
        placementId: PLACEMENT,
        modelId: PROMOTED_MODEL,
        servingLevel: CAPPED & sfwBrowsingLevelsFlag,
      },
    ]);
    expect(dbMock.dbRead.placement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ surface: 'modelPromotion', status: 'approved' }),
      })
    );
  });

  it('serves every live run, first accepted first, each model once', async () => {
    const run = (id: number, modelId: number, acceptedMinutesAgo: number, endsInMinutes = 60) => ({
      id,
      placerId: PLACER,
      resolvedAt: new Date(Date.now() - acceptedMinutesAgo * 60_000),
      data: {
        modelId,
        days: 1,
        acceptedLevel: CAPPED,
        endsAt: new Date(Date.now() + endsInMinutes * 60_000).toISOString(),
      },
    });
    dbMock.dbRead.placement.findMany.mockResolvedValue([
      run(4, 904, 10),
      run(1, 901, 30),
      run(3, 903, 40, -1), // ended
      run(2, 902, 20),
      run(5, 901, 5), // a second run of a model already showing
    ]);
    const served = await getSponsoredModels({ modelId: HOST_MODEL, features: ON });
    expect(served.map(({ placementId }) => placementId)).toEqual([1, 2, 4]);
  });
});

describe('serving with the flag absent', () => {
  it('serves no sponsored model, and reads nothing', async () => {
    // Rows each getter would serve with the flag on, so an empty result means the gate.
    const resolvedAt = new Date(Date.now() - 60_000);
    dbMock.dbRead.placement.findMany.mockResolvedValue([
      { id: PLACEMENT, placerId: PLACER, resolvedAt, data: { modelId: PROMOTED_MODEL, days: 1 } },
      {
        id: PLACEMENT,
        placerId: PLACER,
        resolvedAt,
        data: { postId: POST, days: 1, modelVersionIds: [HOST_VERSION], imageIds: [11] },
      },
    ]);
    await expect(getSponsoredModels({ modelId: HOST_MODEL, features: {} })).resolves.toEqual([]);
    expect(dbMock.dbRead.placement.findMany).not.toHaveBeenCalled();
  });
});

describe('the purchase schemas', () => {
  const gallery = { modelId: 1, postId: 2, days: 3, expectedPrice: 50 };
  const model = { modelId: 1, promotedModelId: 2, days: 3, expectedPrice: 50 };

  it('require the decline fee the buyer was shown', () => {
    expect(createGalleryPromotionSchema.safeParse(gallery).success).toBe(false);
    expect(createModelPromotionSchema.safeParse(model).success).toBe(false);
    expect(
      createGalleryPromotionSchema.safeParse({ ...gallery, expectedDeclineFeePercent: 0 }).success
    ).toBe(true);
    expect(
      createModelPromotionSchema.safeParse({ ...model, expectedDeclineFeePercent: 0 }).success
    ).toBe(true);
  });
});

describe('the space settings schema', () => {
  const space = { entityType: 'user', entityId: 1, mode: 'review' } as const;
  const issues = (input: Record<string, unknown>) => {
    const parsed = placementSpaceSchema.safeParse({ ...space, ...input });
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'));
  };

  it('takes a host decline fee on promotions only', () => {
    expect(issues({ surface: 'galleryPromotion', declineFeePercent: 30 })).toEqual([]);
    expect(issues({ surface: 'modelPromotion', declineFeePercent: 0 })).toEqual([]);
    expect(issues({ surface: 'galleryPromotion', declineFeePercent: 31 })).toEqual([
      'declineFeePercent',
    ]);
    expect(issues({ surface: 'sticker', declineFeePercent: 30 })).toEqual(['declineFeePercent']);
    expect(issues({ surface: 'remixGallery', declineFeePercent: 0 })).toEqual([
      'declineFeePercent',
    ]);
  });
});

describe("the buyer's own models for a page", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    ...promotedModel,
    name: 'Autumn Ink',
    type: 'LORA',
    metrics: [],
    ...over,
  });
  const running = (resolvedAt: Date) => [
    { status: 'approved', resolvedAt, data: { modelId: PROMOTED_MODEL, days: 1 } },
  ];
  const list = (query?: string) =>
    getPromotableModels({ hostModelId: HOST_MODEL, placerId: PLACER, query });
  const buy = () =>
    createModelPromotion({
      placerId: PLACER,
      modelId: HOST_MODEL,
      promotedModelId: PROMOTED_MODEL,
      days: 1,
      expectedDeclineFeePercent: HOST_DECLINE_PERCENT,
      spendType: 'green',
    });

  // Both ends of each rule: a reason the list gives is a purchase refused, and no reason is a purchase made.
  it.each([
    ['one that fits', {}, [], null, null],
    ['a minor model', { minor: true }, [], "Can't be sponsored", 'cannot be promoted'],
    ['a private one', { availability: 'Private' }, [], "Can't be sponsored", 'cannot be promoted'],
    ['an unrated one', { nsfwLevel: 0 }, [], 'Still being rated', 'still being rated'],
    [
      'one rated above the page',
      { nsfwLevel: NsfwLevel.X },
      [],
      "This page doesn't show its rating",
      'rated above',
    ],
    [
      'one already running here',
      {},
      running(new Date()),
      'Already on this page',
      'already promoted',
    ],
    ['one whose run ended', {}, running(new Date(Date.now() - 2 * DAY_MS)), null, null],
  ])('%s: the list and the purchase agree', async (_name, over, placements, reason, refusal) => {
    hostRow = { ...hostModel, gallerySettings: { level: CAPPED } };
    const model = row(over);
    dbMock.dbRead.model.findMany.mockResolvedValue([model]);
    dbMock.dbRead.placement.findMany.mockResolvedValue(placements);
    dbMock.dbWrite.model.findUnique.mockImplementation(
      async ({ where }: { where: { id: number } }) => (where.id === HOST_MODEL ? hostRow : model)
    );
    dbMock.dbWrite.placement.findMany.mockResolvedValue(placements);

    expect(await list()).toEqual([
      { id: PROMOTED_MODEL, name: 'Autumn Ink', type: 'LORA', reason },
    ]);
    if (refusal) await expect(buy()).rejects.toThrow(refusal);
    else await expect(buy()).resolves.toBeTruthy();
  });

  // Asserted on the queries: a mocked findMany returns its rows whatever `where` says.
  const wheres = () => dbMock.dbRead.model.findMany.mock.calls.map(([args]) => args.where);

  it.each([undefined, 'ink', '85', 'https://civitai.com/models/85/autumn-ink'])(
    "only ever reads the buyer's own published models (%s)",
    async (query) => {
      dbMock.dbRead.model.findMany.mockResolvedValue([]);
      await list(query);
      expect(wheres().length).toBeGreaterThan(0);
      for (const where of wheres())
        expect(where).toMatchObject({ userId: PLACER, status: 'Published', deletedAt: null });
    }
  );

  it('puts an exact id ahead of the names that contain it', async () => {
    dbMock.dbRead.model.findMany.mockImplementation(async ({ where }: { where: { id?: number } }) =>
      where.id ? [row()] : [row({ id: 900, name: 'Ink 85' }), row()]
    );
    expect((await list('85')).map((model) => model.id)).toEqual([85, 900]);
  });

  it('answers a link with that model alone, and a link to anything else with nothing', async () => {
    dbMock.dbRead.model.findMany.mockResolvedValue([row()]);
    await list('https://civitai.com/models/85/autumn-ink');
    expect(wheres()).toEqual([expect.objectContaining({ id: 85 })]);

    dbMock.dbRead.model.findMany.mockClear();
    expect(await list('https://civitai.com/posts/85')).toEqual([]);
    expect(dbMock.dbRead.model.findMany).not.toHaveBeenCalled();
  });

  it('searches a number too large to be an id as a name only', async () => {
    dbMock.dbRead.model.findMany.mockResolvedValue([]);
    await list('99999999999');
    expect(wheres()).toEqual([
      expect.objectContaining({ name: { contains: '99999999999', mode: 'insensitive' } }),
    ]);
  });
});
