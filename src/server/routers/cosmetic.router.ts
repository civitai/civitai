import { usageLimits } from '~/shared/constants/usage-limits';
import { getByIdSchema } from '~/server/schema/base.schema';
import {
  equipCosmeticSchema,
  getStickerCosmeticsSchema,
  getPaginatedCosmeticsSchema,
  getSearchEventDecorationsSchema,
  getViewerEventDecorationsSchema,
  patchCosmeticSchema,
  purchaseStickerUsesSchema,
  setCosmeticDefaultSchema,
  setStickerPlacementRatingSchema,
  unequipCosmeticSchema,
  updateEventHatFitSchema,
} from '~/server/schema/cosmetic.schema';
import {
  setStickerPlacementRating,
  getCosmeticDetail,
  getCosmeticShopItemStatuses,
  getStickerCosmetics,
  getStickerAttribution,
  getPaginatedCosmetics,
  equipCosmeticToEntity,
  getSearchEventDecorations,
  getViewerEventDecorations,
  isEveryonesDecorationAnswer,
  unequipCosmetic,
  updateEventHatFit,
} from '~/server/services/cosmetic.service';
import {
  getStickerBalances,
  getStickerOffers,
  getStickerRecentUse,
  purchaseStickerUses,
} from '~/server/services/sticker.service';
import { patchCosmetic } from '~/server/services/cosmetic-edit.service';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import type { GetSearchEventDecorationsInput } from '~/server/schema/cosmetic.schema';
import {
  getVisibleDecorationEvents,
  withoutHiddenEventDecorations,
} from '~/server/events/event-decoration-access';
import { edgeCacheIt, noEdgeCache, rateLimit } from '~/server/middleware.trpc';
import { CacheTTL } from '~/server/common/constants';
import {
  middleware,
  isFlagProtected,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  verifiedProcedure,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import { eventViewerOf } from '~/server/events/event-viewer';
import {
  getOfferedDefaultSidebarBackgrounds,
  setCosmeticDefault,
} from '~/server/services/default-cosmetics.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Search hits come from the index, which carries no hats, so the grid asks for them. From launch
// the answer is everyone's and is cached at the edge; a viewer who sees otherwise (a tester in the
// preview), or a moment when the signed-out see nothing (preview, kill switch), is never cached.
// The viewer's events are read once, here, and the answer is built from that same set.
// It mutates the root cache rather than replacing it: an anonymous request starts cacheable, and
// `responseMeta` reads the root. No stale-while-revalidate, so a kill switch clears within the TTL.
const searchDecorationGate = middleware(async ({ ctx, input, next }) => {
  const { entityType } = input as GetSearchEventDecorationsInput;
  const decorationEvents = await getVisibleDecorationEvents(entityType, eventViewerOf(ctx));
  if (!ctx.cache) return next({ ctx: { decorationEvents } });
  if (
    await isEveryonesDecorationAnswer(entityType, decorationEvents, ctx.user && eventViewerOf(ctx))
  ) {
    const result = await next({ ctx: { decorationEvents } });
    ctx.cache.staleWhileRevalidate = 0;
    return result;
  }
  return next({
    ctx: {
      decorationEvents,
      cache: Object.assign(ctx.cache, { skip: true, canCache: false, edgeTTL: 0, browserTTL: 0 }),
    },
  });
});

export const cosmeticRouter = router({
  getById: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getByIdSchema)
    .query(async ({ input, ctx }) => {
      const cosmetic = await getCosmeticDetail(input);
      const viewer = eventViewerOf(ctx);
      // Moderators edit event decorations in every state, armed launch included.
      if (!cosmetic || viewer.isModerator) return cosmetic;
      // An event decoration the viewer may not see yet reads as missing, like an unknown id.
      const [visible] = await withoutHiddenEventDecorations([{ cosmetic }], viewer);
      return visible ? cosmetic : null;
    }),
  getShopItemStatuses: moderatorProcedure
    .input(getByIdSchema)
    .query(({ input }) => getCosmeticShopItemStatuses(input)),
  // The same answer for every viewer: artwork read from the shared cosmetic cache by id,
  // nothing about the caller. Edge-cached, and shared with signed-in viewers through
  // SHARED_EDGE_CACHE_PROCEDURES; the client sorts the ids so one set is one URL. An hour
  // bounds how long an admin edit to a sticker's artwork can be served stale.
  getSticker: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getStickerCosmeticsSchema)
    .use(edgeCacheIt({ ttl: CacheTTL.hour }))
    .query(({ input }) => {
      return getStickerCosmetics(input);
    }),
  // Who made a sticker and where to buy it, for the attribution card on an
  // inline sticker. Public: the answer is the same for every viewer, and the
  // sticker is already visible to anyone reading the comment.
  getStickerAttribution: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getStickerCosmeticsSchema)
    .query(({ input }) => {
      return getStickerAttribution(input);
    }),
  // Remaining uses per owned sticker, so the picker can show a balance instead
  // of the user discovering it as a failed comment submit.
  getStickerBalances: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .query(({ ctx }) => getStickerBalances(ctx.user.id)),
  // When the placer last reached for each of their stickers, which is what the
  // tray sorts by before it falls back to what they bought most recently.
  getStickerRecentUse: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .query(({ ctx }) => getStickerRecentUse(ctx.user.id)),
  // What refilling a sticker costs, both ways: one more use, or another batch
  // through its listing where one is still on sale.
  getStickerOffers: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getStickerCosmeticsSchema)
    .query(({ input, ctx }) => getStickerOffers({ ...input, viewerId: ctx.user.id })),
  // Topping up a sticker the user already owns, offered where they run out.
  // Money moves, so it matches the shop purchase's procedure: verified account,
  // no API keys.
  purchaseStickerUses: verifiedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.CollectionsWrite, blockApiKeys: true })
    .input(purchaseStickerUsesSchema)
    .mutation(({ input, ctx }) => {
      const [buzzType] = getAllowedAccountTypes(ctx.features);
      return purchaseStickerUses({
        ...input,
        userId: ctx.user.id,
        buzzType,
        stickersEnabled: ctx.features.stickers,
      });
    }),
  getPaged: moderatorProcedure.input(getPaginatedCosmeticsSchema).query(({ input }) => {
    return getPaginatedCosmetics(input);
  }),
  setStickerPlacementRating: moderatorProcedure
    .input(setStickerPlacementRatingSchema)
    .mutation(({ input }) => setStickerPlacementRating(input)),
  setDefault: moderatorProcedure
    .input(setCosmeticDefaultSchema)
    .mutation(({ input }) => setCosmeticDefault(input)),
  getDefaultSidebarBackgrounds: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .use(isFlagProtected('profileRedesign'))
    .query(() => getOfferedDefaultSidebarBackgrounds()),
  // Takes effect on every card wearing the hat at once; the editor previews it first.
  updateEventHatFit: moderatorProcedure
    .input(updateEventHatFitSchema)
    .mutation(({ input }) => updateEventHatFit(input)),
  // The cosmetic editor's save. Session only: scripts use the REST `cosmetic.update`.
  patch: moderatorProcedure
    .meta({ blockApiKeys: true })
    .input(patchCosmeticSchema)
    .mutation(({ input, ctx }) => patchCosmetic(input, { userId: ctx.user.id, track: ctx.track })),
  // The viewer's own preview hats, for cards served from a cache every viewer shares (the home
  // blocks), which can only carry the hats everyone sees. Per viewer, so never cached anywhere.
  getViewerEventDecorations: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getViewerEventDecorationsSchema)
    .use(noEdgeCache())
    // A flagged viewer's homepage asks once per block section, about a dozen times a load.
    .use(rateLimit(usageLimits('cosmetics.event-decorations')))
    .query(({ input, ctx }) =>
      getViewerEventDecorations({
        ids: input.ids,
        entity: input.entityType,
        viewer: eventViewerOf(ctx),
      })
    ),
  // The search grids' hats, one call per page of hits. See searchDecorationGate.
  getEventDecorationsForSearch: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getSearchEventDecorationsSchema)
    .use(searchDecorationGate)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    // Counts only what reaches the origin; edge hits never do. One call per 50 hits scrolled.
    .use(rateLimit(usageLimits('cosmetics.event-decorations')))
    .query(({ input, ctx }) =>
      getSearchEventDecorations({
        ids: input.ids,
        entity: input.entityType,
        events: ctx.decorationEvents,
      })
    ),
  equipContentDecoration: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(equipCosmeticSchema)
    .mutation(({ input, ctx }) =>
      equipCosmeticToEntity({
        ...input,
        userId: ctx.user.id,
        isModerator: eventViewerOf(ctx).isModerator,
      })
    ),
  unequipCosmetic: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(unequipCosmeticSchema)
    .mutation(({ input, ctx }) => unequipCosmetic({ ...input, userId: ctx.user.id })),
});
