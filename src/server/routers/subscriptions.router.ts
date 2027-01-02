import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import {
  getPlansSchema,
  getUserSubscriptionSchema,
  claimPrepaidTokenSchema,
  purchaseMembershipWithBuzzSchema,
} from '~/server/schema/subscriptions.schema';
import {
  getPlansHandler,
  getUserSubscriptionHandler,
  getAllUserSubscriptionsHandler,
} from './../controllers/subscriptions.controller';
import {
  publicProcedure,
  protectedProcedure,
  moderatorProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import {
  BuzzMembershipRefusedError,
  claimPrepaidToken,
  claimAllPrepaidTokens,
  unlockTokensForUser,
  getHistoricalPrepaidDeliveries,
  getUserMembershipHistory,
  purchaseMembershipWithBuzz,
} from '~/server/services/subscriptions.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { throwBadRequestError } from '~/server/utils/errorHandling';

const buzzMembershipProcedure = protectedProcedure
  .meta({ requiredScope: TokenScope.UserWrite })
  .use(({ ctx, next }) => {
    if (!ctx.features.buzzMemberships) throw new TRPCError({ code: 'FORBIDDEN' });
    return next();
  });

export const subscriptionsRouter = router({
  getPlans: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getPlansSchema)
    .query(getPlansHandler),
  getUserSubscription: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getUserSubscriptionSchema.partial().optional())
    .query(getUserSubscriptionHandler),
  getAllUserSubscriptions: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getAllUserSubscriptionsHandler),
  getMembershipHistory: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) => getUserMembershipHistory({ userId: ctx.user.id })),
  claimPrepaidToken: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.UserWrite, blockApiKeys: true })
    .input(claimPrepaidTokenSchema)
    .mutation(async ({ input, ctx }) => {
      return claimPrepaidToken({ tokenId: input.tokenId, userId: ctx.user.id });
    }),
  // Spends the caller's Buzz on a membership. tRPC shallow-merges meta, so this keeps the
  // requiredScope that buzzMembershipProcedure sets.
  purchaseWithBuzz: buzzMembershipProcedure
    .use(refuseImpersonatedMoney)
    .meta({ blockApiKeys: true })
    .input(purchaseMembershipWithBuzzSchema)
    .mutation(async ({ input, ctx }) => {
      // Domain decides the currency: green on .com, yellow on .red. Resolved here rather
      // than accepted as input so a crafted request can't spend the other colour.
      const [buzzType] = getAllowedAccountTypes(ctx.features);

      return purchaseMembershipWithBuzz({
        priceId: input.priceId,
        buzzType,
        userId: ctx.user.id,
        idempotencyKey: input.idempotencyKey,
      }).catch((error) => {
        // A 4xx ends the action for the client, so its next attempt is a new purchase. Only this refusal has
        // settled any charge made under the key.
        if (error instanceof BuzzMembershipRefusedError && error.reason === 'active-membership')
          throw throwBadRequestError(error.message, error);
        throw error;
      });
    }),
  claimAllPrepaidTokens: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.UserWrite, blockApiKeys: true })
    .mutation(async ({ ctx }) => {
      return claimAllPrepaidTokens({ userId: ctx.user.id });
    }),
  getHistoricalPrepaidDeliveries: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(z.object({ accountType: z.enum(['yellow', 'green']).default('yellow') }))
    .query(async ({ input, ctx }) => {
      return getHistoricalPrepaidDeliveries({
        userId: ctx.user.id,
        accountType: input.accountType,
      });
    }),
  unlockTokens: moderatorProcedure
    .input(z.object({ userId: z.number(), force: z.boolean().optional() }))
    .mutation(async ({ input }) => {
      return unlockTokensForUser({ userId: input.userId, force: input.force });
    }),
});
