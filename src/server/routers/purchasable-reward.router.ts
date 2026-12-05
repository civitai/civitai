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
import { moderatorProcedure, protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const purchasableRewardRouter = router({
  getPaged: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getPaginatedPurchasableRewardsSchema)
    .query(({ input, ctx }) => {
      return getPaginatedPurchasableRewards({ ...input, userId: ctx?.user?.id });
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
