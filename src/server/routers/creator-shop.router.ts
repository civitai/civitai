import { getByIdSchema } from '~/server/schema/base.schema';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { assertCosmeticTypeEnabled } from '~/server/services/creator-shop-type-gate';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import {
  checkStickerSlugSchema,
  creatorMysteryPacksEnabled,
  getCommunityCosmeticsSchema,
  getCreatorShopSchema,
  getCreatorShopSettingsSchema,
  getEarlyAccessPricesSchema,
  getManageItemsSchema,
  getPublicShopItemsSchema,
  getCreatorReviewRecordSchema,
  getReviewActorsSchema,
  getReviewQueueCountsSchema,
  getReviewQueueSchema,
  getSimilarCosmeticsSchema,
  getShopItemResellersSchema,
  reorderResoldItemsSchema,
  resoldItemSchema,
  lowerMysteryPackPriceSchema,
  reviseMysteryPackSchema,
  reviewCreatorShopItemSchema,
  setCreatorShopItemListedSchema,
  submitCreatorShopItemSchema,
  submitCreatorShopPackSchema,
  submitMysteryPackSchema,
  refundShopPurchasesSchema,
  takedownCosmeticShopItemSchema,
  updateCreatorShopPackSchema,
  updateCreatorShopItemSchema,
  updateCreatorShopSettingsSchema,
  withdrawMysteryPackRevisionSchema,
} from '~/server/schema/creator-shop.schema';
import {
  archiveCreatorShopItem,
  setCreatorShopItemListed,
  deleteCreatorShopItem,
  getCommunityCosmetics,
  getCreatorShop,
  getCreatorShopManageItems,
  getCreatorShopResaleStats,
  getEarlyAccessModelPrices,
  addResoldItem,
  getPublicShopItemsForResale,
  getResoldItemsForManage,
  getShopItemResellers,
  removeResoldItem,
  reorderResoldItems,
  getCreatorShopReviewQueue,
  getCreatorShopReviewQueueCounts,
  getCreatorReviewRecord,
  getReviewActors,
  getCreatorShopSettings,
  reviewCreatorShopItem,
  submitCreatorShopItem,
  takedownCosmeticShopItem,
  unarchiveCreatorShopItem,
  updateCreatorShopItem,
  updateCreatorShopSettings,
} from '~/server/services/creator-shop.service';
import {
  getBundlableCosmetics,
  getPackDetail,
  submitCreatorShopPack,
  updateCreatorShopPack,
} from '~/server/services/creator-shop-pack.service';
import { getCreatorShopFees } from '~/server/services/creator-shop-fees.service';
import { refundShopPurchases } from '~/server/services/creator-shop-withdrawn-refund.service';
import { takedownMysteryBox } from '~/server/services/mystery-box-takedown.service';
import {
  lowerMysteryPackPrice,
  reviseMysteryPack,
  submitMysteryPack,
  withdrawMysteryPackRevision,
} from '~/server/services/creator-mystery-pack.service';
import {
  getMyMysteryPacks,
  getMysteryPackCandidates,
} from '~/server/services/creator-mystery-pack-read.service';
import { getMysteryPackReview } from '~/server/services/creator-mystery-pack-review.service';
import { getRegion } from '~/server/utils/region-blocking';
import { servicesCountForPublish } from '~/server/services/creator-service.service';
import { assertCanOpenCreatorShop } from '~/server/services/creator-shop-open.service';
import { getSimilarCosmetics } from '~/server/services/cosmetic-phash.service';
import { isStickerSlugAvailable } from '~/server/services/cosmetic.service';
import * as z from 'zod';
import {
  guardedProcedure,
  isFlagProtected,
  middleware,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';

// Every Creator Shop endpoint is gated on the `creatorShop` feature flag
// server-side (the flag also hides the UI). The flag falls back to `['mod']` but
// is Flipt-controllable (`creator-shop`), so testers can be unlocked without a
// deploy. Opening a shop also needs a Creator Score: `opensShop` is on every door
// that puts something in one.
const creatorShopProcedure = protectedProcedure.use(isFlagProtected('creatorShop'));

// Used before `.input()`, so a refused caller hears the score rather than a validation error.
const opensShop = middleware(async ({ ctx, next }) => {
  if (ctx.user && !ctx.user.isModerator) await assertCanOpenCreatorShop(ctx.user.id);
  return next();
});

// Packs are flag-gated at the mutation, not just hidden from lists: an id in
// hand would otherwise be enough to build or edit one.
const assertPacksEnabled = (features: FeatureAccess) => {
  if (!features.cosmeticPacks) throw throwAuthorizationError('Packs are not available yet');
};

const assertMysteryPacksEnabled = (features: FeatureAccess) => {
  if (!creatorMysteryPacksEnabled(features))
    throw throwAuthorizationError('Mystery packs are not available yet');
};

export const creatorShopRouter = router({
  // #region [Creator: submit & manage]
  submitItem: creatorShopProcedure
    .use(refuseImpersonatedMoney)
    .use(opensShop)
    .input(submitCreatorShopItemSchema)
    .mutation(({ input, ctx }) => {
      assertCosmeticTypeEnabled(ctx.features, input.cosmeticType);
      return submitCreatorShopItem({ ...input, userId: ctx.user.id });
    }),
  // #region [Packs]
  submitPack: creatorShopProcedure
    .use(refuseImpersonatedMoney)
    .use(opensShop)
    .input(submitCreatorShopPackSchema)
    .mutation(({ input, ctx }) => {
      assertPacksEnabled(ctx.features);
      return submitCreatorShopPack({
        ...input,
        userId: ctx.user.id,
        stickersEnabled: ctx.features.stickers,
      });
    }),
  updatePack: creatorShopProcedure.input(updateCreatorShopPackSchema).mutation(({ input, ctx }) => {
    assertPacksEnabled(ctx.features);
    return updateCreatorShopPack({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
      stickersEnabled: ctx.features.stickers,
    });
  }),
  getPack: publicProcedure.input(getByIdSchema).query(({ input, ctx }) =>
    getPackDetail({
      shopItemId: input.id,
      userId: ctx.user?.id,
      isModerator: ctx.user?.isModerator,
    })
  ),
  getBundlable: creatorShopProcedure
    .input(
      z.object({
        query: z.string().optional(),
        limit: z.number().min(1).max(100).optional(),
        types: z.array(z.enum(CosmeticType)).optional(),
      })
    )
    .query(({ input, ctx }) =>
      getBundlableCosmetics({
        ...input,
        userId: ctx.user.id,
        // Stickers stay out of the picker while the flag is off; the submit
        // mutation refuses them regardless.
        types: ctx.features.stickers
          ? input.types
          : (input.types ?? Object.values(CosmeticType)).filter((t) => t !== CosmeticType.Sticker),
      })
    ),
  // #endregion
  // #region [Mystery packs] guardedProcedure: a muted creator is refused before the service runs.
  submitMysteryPack: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(opensShop)
    .input(submitMysteryPackSchema)
    .mutation(({ input, ctx }) => {
      assertMysteryPacksEnabled(ctx.features);
      return submitMysteryPack({
        ...input,
        userId: ctx.user.id,
        countryCode: ctx.req ? getRegion(ctx.req).countryCode : null,
        stickersEnabled: ctx.features.stickers,
      });
    }),
  reviseMysteryPack: guardedProcedure.input(reviseMysteryPackSchema).mutation(({ input, ctx }) => {
    assertMysteryPacksEnabled(ctx.features);
    return reviseMysteryPack({
      ...input,
      userId: ctx.user.id,
      countryCode: ctx.req ? getRegion(ctx.req).countryCode : null,
      stickersEnabled: ctx.features.stickers,
    });
  }),
  withdrawMysteryPackRevision: guardedProcedure
    .input(withdrawMysteryPackRevisionSchema)
    .mutation(({ input, ctx }) => {
      assertMysteryPacksEnabled(ctx.features);
      return withdrawMysteryPackRevision({ ...input, userId: ctx.user.id });
    }),
  getMysteryPackCandidates: creatorShopProcedure.query(({ ctx }) => {
    assertMysteryPacksEnabled(ctx.features);
    return getMysteryPackCandidates({
      creatorId: ctx.user.id,
      stickersEnabled: ctx.features.stickers,
    });
  }),
  getMyMysteryPacks: creatorShopProcedure
    .input(z.object({ userId: z.number().int().positive().optional() }))
    .query(({ input, ctx }) => {
      assertMysteryPacksEnabled(ctx.features);
      return getMyMysteryPacks({
        ownerId: input.userId ?? ctx.user.id,
        viewer: { id: ctx.user.id, isModerator: ctx.user.isModerator },
      });
    }),
  lowerMysteryPackPrice: guardedProcedure
    .input(lowerMysteryPackPriceSchema)
    .mutation(({ input, ctx }) => {
      assertMysteryPacksEnabled(ctx.features);
      return lowerMysteryPackPrice({ ...input, userId: ctx.user.id });
    }),
  // #endregion
  updateItem: creatorShopProcedure
    .input(updateCreatorShopItemSchema)
    .mutation(({ input, ctx }) =>
      updateCreatorShopItem({ ...input, userId: ctx.user.id, isModerator: ctx.user.isModerator })
    ),
  archiveItem: creatorShopProcedure.input(getByIdSchema).mutation(({ input, ctx }) =>
    archiveCreatorShopItem({
      id: input.id,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    })
  ),
  setItemListed: creatorShopProcedure
    .input(setCreatorShopItemListedSchema)
    .mutation(({ input, ctx }) =>
      setCreatorShopItemListed({
        id: input.id,
        listed: input.listed,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
      })
    ),
  unarchiveItem: creatorShopProcedure.input(getByIdSchema).mutation(({ input, ctx }) =>
    unarchiveCreatorShopItem({
      id: input.id,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    })
  ),
  deleteItem: creatorShopProcedure.input(getByIdSchema).mutation(({ input, ctx }) =>
    deleteCreatorShopItem({
      id: input.id,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    })
  ),
  // Moderators may inspect another creator's shop by passing their userId.
  getManageItems: creatorShopProcedure.input(getManageItemsSchema).query(({ input, ctx }) =>
    getCreatorShopManageItems({
      userId: ctx.user.isModerator && input.userId ? input.userId : ctx.user.id,
    })
  ),
  getResaleStats: creatorShopProcedure.input(getManageItemsSchema).query(({ input, ctx }) =>
    getCreatorShopResaleStats({
      userId: ctx.user.isModerator && input.userId ? input.userId : ctx.user.id,
    })
  ),
  // Cross-creator selling: browse public cosmetics + list one in your own shop.
  getPublicShopItems: creatorShopProcedure.input(getPublicShopItemsSchema).query(({ input, ctx }) =>
    getPublicShopItemsForResale({
      ...input,
      userId: ctx.user.id,
      stickersEnabled: ctx.features.stickers,
    })
  ),
  checkStickerSlug: creatorShopProcedure
    .input(checkStickerSlugSchema)
    .query(({ input }) => isStickerSlugAvailable(input)),
  getResoldItems: creatorShopProcedure.query(({ ctx }) =>
    getResoldItemsForManage({ userId: ctx.user.id })
  ),
  addResoldItem: creatorShopProcedure
    .use(opensShop)
    .input(resoldItemSchema)
    .mutation(({ input, ctx }) => addResoldItem({ ...input, userId: ctx.user.id })),
  removeResoldItem: creatorShopProcedure
    .input(resoldItemSchema)
    .mutation(({ input, ctx }) => removeResoldItem({ ...input, userId: ctx.user.id })),
  reorderResoldItems: creatorShopProcedure
    .input(reorderResoldItemsSchema)
    .mutation(({ input, ctx }) => reorderResoldItems({ ...input, userId: ctx.user.id })),
  // Who resells one of YOUR items — the service refuses anyone else's.
  getItemResellers: creatorShopProcedure.input(getShopItemResellersSchema).query(({ input, ctx }) =>
    getShopItemResellers({
      ...input,
      userId: ctx.user.id,
      isModerator: ctx.user.isModerator,
    })
  ),
  // #endregion

  // #region [Public: storefront]
  getShop: publicProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getCreatorShopSchema)
    .query(({ input, ctx }) =>
      getCreatorShop({
        ...input,
        viewerId: ctx.user?.id,
        stickersEnabled: ctx.features.stickers,
        packsEnabled: ctx.features.cosmeticPacks,
        isModerator: ctx.user?.isModerator,
        preview: input.preview && !!ctx.user?.isModerator,
      })
    ),
  // Deliberately uncached: the form quotes these numbers and the submission is
  // rejected if they no longer match what the server charges.
  getFees: publicProcedure.query(() => getCreatorShopFees()),
  getEarlyAccessPrices: publicProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getEarlyAccessPricesSchema)
    .query(({ input }) => getEarlyAccessModelPrices(input)),
  // Site-wide community cosmetics hub feed on /shop.
  getCommunityCosmetics: publicProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getCommunityCosmeticsSchema)
    .query(({ input, ctx }) =>
      getCommunityCosmetics({
        ...input,
        viewerId: ctx.user?.id,
        stickersEnabled: ctx.features.stickers,
        packsEnabled: ctx.features.cosmeticPacks,
      })
    ),
  // #endregion

  // #region [Shop settings]
  getSettings: creatorShopProcedure.input(getCreatorShopSettingsSchema).query(({ input, ctx }) =>
    getCreatorShopSettings({
      userId: ctx.user.isModerator && input.userId ? input.userId : ctx.user.id,
    })
  ),
  updateSettings: creatorShopProcedure
    .input(updateCreatorShopSettingsSchema)
    .mutation(({ input, ctx }) => {
      const { userId: targetUserId, ...patch } = input;
      const userId = ctx.user.isModerator && targetUserId ? targetUserId : ctx.user.id;
      return updateCreatorShopSettings({
        ...patch,
        userId,
        servicesEnabled: servicesCountForPublish({
          shopOwnerId: userId,
          callerId: ctx.user.id,
          callerHasServicesFlag: ctx.features.creatorServices,
        }),
      });
    }),
  // #endregion

  // #region [Moderator: review queue]
  getReviewQueue: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getReviewQueueSchema)
    .query(({ input }) => getCreatorShopReviewQueue(input)),
  getReviewQueueCounts: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getReviewQueueCountsSchema)
    .query(({ input }) => getCreatorShopReviewQueueCounts(input)),
  getCreatorReviewRecord: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getCreatorReviewRecordSchema)
    .query(({ input }) => getCreatorReviewRecord(input)),
  getReviewActors: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getReviewActorsSchema)
    .query(({ input }) => getReviewActors(input)),
  // Flag-gated so the flag turns the LOOKUP off, not just the panel: a match list
  // built on a hash too narrow to separate imitations from unrelated artwork is
  // worse than no list, because a mod reads a ranked list as a ranking.
  getSimilarCosmetics: moderatorProcedure
    .use(isFlagProtected('cosmeticSimilarity'))
    .input(getSimilarCosmeticsSchema)
    .query(({ input }) => getSimilarCosmetics(input)),
  getMysteryPackReview: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(getByIdSchema)
    .query(({ input, ctx }) =>
      getMysteryPackReview({ listingId: input.id, stickersEnabled: ctx.features.stickers })
    ),
  reviewItem: moderatorProcedure
    .use(isFlagProtected('creatorShop'))
    .input(reviewCreatorShopItemSchema)
    .mutation(({ input, ctx }) =>
      reviewCreatorShopItem({
        ...input,
        reviewerId: ctx.user.id,
        stickersEnabled: ctx.features.stickers,
      })
    ),
  // Deliberately not flag-gated: takedowns cover official shop items too, and
  // pulling infringing content can't wait on the Creator Shop rollout.
  takedownItem: moderatorProcedure
    .input(takedownCosmeticShopItemSchema)
    .mutation(({ input, ctx }) => takedownCosmeticShopItem({ ...input, moderatorId: ctx.user.id })),
  takedownMysteryBox: moderatorProcedure
    .input(takedownCosmeticShopItemSchema)
    .mutation(({ input, ctx }) => takedownMysteryBox({ ...input, moderatorId: ctx.user.id })),
  // Not flag-gated, like takedowns: refunding a sale can't wait on the rollout.
  refundPurchases: moderatorProcedure
    .input(refundShopPurchasesSchema)
    .mutation(({ input, ctx }) => refundShopPurchases({ ...input, moderatorId: ctx.user.id })),
  // #endregion
});
