import { getByIdSchema } from '~/server/schema/base.schema';
import { editorViewer } from '~/server/auth/full-user-credential';
import {
  purchasableRewardPurchaseSchema,
  purchasableRewardUpsertSchema,
  getPaginatedPurchasableRewardsSchema,
  getPaginatedPurchasableRewardsModeratorSchema,
} from '~/server/schema/purchasable-reward.schema';
import {
  getPaginatedPurchasableRewards,
  purchasableRewardUpsert,
  purchasableRewardPurchase,
  getPurchasableReward,
  getPaginatedPurchasableRewardsModerator,
} from '~/server/services/purchasable-reward.service';
import {
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { withoutImageMetaIf } from '~/server/utils/generation-data-access';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';

export const purchasableRewardRouter = router({
  getPaged: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getPaginatedPurchasableRewardsSchema)
    .query(async ({ input, ctx }) => {
      const page = await getPaginatedPurchasableRewards({ ...input, userId: ctx?.user?.id });
      // `generationDataRequiresLogin`: a signed-out viewer's covers carry no `meta`. Only a
      // signed-out answer is edge-cached here (createContext).
      const withheld = generationDataSignInRequired({
        signedIn: !!ctx.user,
        features: ctx.features,
      });
      if (!withheld) return page;
      return {
        ...page,
        items: page.items.map((item) =>
          item.coverImage
            ? { ...item, coverImage: withoutImageMetaIf(true, item.coverImage) }
            : item
        ),
      };
    }),
  getModeratorPaged: moderatorProcedure
    .input(getPaginatedPurchasableRewardsModeratorSchema)
    .query(({ input, ctx }) => {
      return getPaginatedPurchasableRewardsModerator(input, editorViewer(ctx));
    }),
  upsert: moderatorProcedure.input(purchasableRewardUpsertSchema).mutation(({ input, ctx }) => {
    return purchasableRewardUpsert({ ...input, userId: ctx.user.id });
  }),
  purchase: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.CollectionsWrite, blockApiKeys: true })
    .input(purchasableRewardPurchaseSchema)
    .mutation(({ input, ctx }) => {
      return purchasableRewardPurchase({
        ...input,
        userId: ctx.user.id,
        buzzType: getAllowedAccountTypes(ctx.features)[0],
      });
    }),
  getById: moderatorProcedure.input(getByIdSchema).query(({ input, ctx }) => {
    return getPurchasableReward(input, editorViewer(ctx));
  }),
});
