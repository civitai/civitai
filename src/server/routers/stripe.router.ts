import {
  createCustomerHandler,
  createSubscriptionSessionHandler,
  previewSubscriptionChangeHandler,
  createManageSubscriptionSessionHandler,
  createDonateSessionHandler,
  getBuzzPackagesHandler,
  getPaymentIntentHandler,
  getSetupIntentHandler,
  createCancelSubscriptionSessionHandler,
  cancelSubscriptionWithFallbackHandler,
} from './../controllers/stripe.controller';
import {
  publicProcedure,
  router,
  protectedProcedure,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import * as Schema from '../schema/stripe.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { rateLimit } from '~/server/middleware.trpc';
import { usageLimits } from '~/shared/constants/usage-limits';

export const stripeRouter = router({
  createCustomer: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(createCustomerHandler),
  createSubscriptionSession: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(Schema.createSubscribeSessionSchema)
    .mutation(createSubscriptionSessionHandler),
  previewSubscriptionChange: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(Schema.previewSubscriptionChangeSchema)
    .use(rateLimit(usageLimits('account.plan-change-previews')))
    .query(previewSubscriptionChangeHandler),
  createManageSubscriptionSession: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(createManageSubscriptionSessionHandler),
  createCancelSubscriptionSession: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(createCancelSubscriptionSessionHandler),
  cancelSubscriptionWithFallback: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .mutation(cancelSubscriptionWithFallbackHandler),
  createDonateSession: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(Schema.createDonateSessionSchema)
    .mutation(createDonateSessionHandler),
  getBuzzPackages: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(getBuzzPackagesHandler),
  getPaymentIntent: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(Schema.paymentIntentCreationSchema)
    .mutation(getPaymentIntentHandler),
  getSetupIntent: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(Schema.setupIntentCreateSchema)
    .query(getSetupIntentHandler),
});
