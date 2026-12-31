import {
  actOnPromotionSchema,
  createGalleryPromotionSchema,
  createModelPromotionSchema,
  getModelPromotionOfferSchema,
  getPromotableModelsSchema,
  getPromotionHostsForPostSchema,
  getPromotionQueueSchema,
} from '~/server/schema/promotion.schema';
import {
  actOnPromotion,
  createGalleryPromotion,
  createModelPromotion,
  getModelPromotionOffer,
  getMyPromotions,
  getPendingPromotions,
  getPromotableModels,
  getPromotionHostsForPost,
} from '~/server/services/promotion.service';
import {
  guardedProcedure,
  middleware,
  protectedProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import { domainSpendType } from '~/server/utils/buzz-helpers';
import { assertPromotionsEnabled } from '~/server/utils/promotion-gate';
import type { PromotionSurface } from '~/shared/utils/promotion';

const promotionsEnabled = (surface?: PromotionSurface) =>
  middleware(({ ctx, next }) => {
    assertPromotionsEnabled(ctx, surface);
    return next();
  });
// Open on either surface's flag. A procedure that knows its surface must narrow to it; `act` narrows in
// the service, for an accept only.
const promotionProcedure = protectedProcedure.use(promotionsEnabled());

export const promotionRouter = router({
  createGalleryPromotion: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(promotionsEnabled('galleryPromotion'))
    .input(createGalleryPromotionSchema)
    .mutation(({ input, ctx }) =>
      // `...input` first, so no client value can survive the session's id.
      createGalleryPromotion({
        ...input,
        placerId: ctx.user.id,
        spendType: domainSpendType(ctx.features),
      })
    ),

  createModelPromotion: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(promotionsEnabled('modelPromotion'))
    .input(createModelPromotionSchema)
    .mutation(({ input, ctx }) =>
      createModelPromotion({
        ...input,
        placerId: ctx.user.id,
        spendType: domainSpendType(ctx.features),
      })
    ),

  act: promotionProcedure
    .use(refuseImpersonatedMoney)
    .input(actOnPromotionSchema)
    .mutation(({ input, ctx }) =>
      actOnPromotion({ ...input, userId: ctx.user.id, features: ctx.features })
    ),

  getHostsForPost: promotionProcedure
    .use(promotionsEnabled('galleryPromotion'))
    .input(getPromotionHostsForPostSchema)
    .query(({ input, ctx }) => getPromotionHostsForPost({ ...input, placerId: ctx.user.id })),

  getModelOffer: promotionProcedure
    .use(promotionsEnabled('modelPromotion'))
    .input(getModelPromotionOfferSchema)
    .query(({ input, ctx }) => getModelPromotionOffer({ ...input, placerId: ctx.user.id })),

  getPromotableModels: promotionProcedure
    .use(promotionsEnabled('modelPromotion'))
    .input(getPromotableModelsSchema)
    .query(({ input, ctx }) => getPromotableModels({ ...input, placerId: ctx.user.id })),

  getPending: promotionProcedure.input(getPromotionQueueSchema).query(({ input, ctx }) => {
    assertPromotionsEnabled(ctx, input.surface);
    return getPendingPromotions({ ...input, ownerId: ctx.user.id });
  }),

  getMine: promotionProcedure.input(getPromotionQueueSchema).query(({ input, ctx }) => {
    assertPromotionsEnabled(ctx, input.surface);
    return getMyPromotions({ ...input, placerId: ctx.user.id });
  }),
});
