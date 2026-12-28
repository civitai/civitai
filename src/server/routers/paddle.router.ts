import {
  cancelSubscriptionHandler,
  updateSubscriptionPlanHandler,
  getManagementUrlsHandler,
  getOrCreateCustomerHandler,
  refreshSubscriptionHandler,
  hasPaddleSubscriptionHandler,
  cancelEmailHandler,
} from '~/server/controllers/paddle.controller';
import { router, protectedProcedure, refuseImpersonatedMoney } from '~/server/trpc';
import { updateSubscriptionInputSchema } from '~/server/schema/paddle.schema';
import { refreshSubscription } from '../services/paddle.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const paddleRouter = router({
  updateSubscription: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(updateSubscriptionInputSchema)
    .mutation(updateSubscriptionPlanHandler),
  // cancelSubscription: protectedProcedure.mutation(cancelSubscriptionHandler),
  cancelSubscription: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(cancelEmailHandler),
  getManagementUrls: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .query(getManagementUrlsHandler),
  getOrCreateCustomer: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(getOrCreateCustomerHandler),
  refreshSubscription: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .mutation(refreshSubscriptionHandler),
  hasSubscription: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(hasPaddleSubscriptionHandler),
});
