import {
  createBuzzPurchaseTransactionHandler,
  cancelSubscriptionHandler,
  processCompleteBuzzTransactionHandler,
  updateSubscriptionPlanHandler,
  purchaseBuzzWithSubscriptionHandler,
  getManagementUrlsHandler,
  getOrCreateCustomerHandler,
  refreshSubscriptionHandler,
  hasPaddleSubscriptionHandler,
  cancelEmailHandler,
} from '~/server/controllers/paddle.controller';
import { router, protectedProcedure, refuseImpersonatedMoney } from '~/server/trpc';
import {
  transactionCreateSchema,
  transactionWithSubscriptionCreateSchema,
  updateSubscriptionInputSchema,
} from '~/server/schema/paddle.schema';
import { getByIdStringSchema } from '~/server/schema/base.schema';
import { refreshSubscription } from '../services/paddle.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const paddleRouter = router({
  createBuzzPurchaseTransaction: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(transactionCreateSchema)
    .mutation(createBuzzPurchaseTransactionHandler),
  processCompleteBuzzTransaction: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full, blockApiKeys: true })
    .input(getByIdStringSchema)
    .mutation(processCompleteBuzzTransactionHandler),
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
  purchaseBuzzWithSubscription: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full, blockApiKeys: true })
    .input(transactionWithSubscriptionCreateSchema)
    .mutation(purchaseBuzzWithSubscriptionHandler),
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
