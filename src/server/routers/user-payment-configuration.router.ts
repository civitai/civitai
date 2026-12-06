import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { protectedProcedure, rejectImpersonation, router } from '~/server/trpc';
import { getHandler } from '../controllers/user-payment-configuration.controller';
import {
  getStripeConnectOnboardingLink,
  getTipaltiDashboardUrl,
} from '../services/user-payment-configuration.service';
import { getTipaltiDashbordUrlSchema } from '~/server/schema/user-payment-configuration.schema';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const userPaymentConfigurationRouter = router({
  get: protectedProcedure.meta({ requiredScope: TokenScope.Full }).query(getHandler),
  getOnboardinLink: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .query(({ ctx }) => getStripeConnectOnboardingLink({ userId: ctx.user.id })),

  getTipaltiDashboardUrl: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .input(getTipaltiDashbordUrlSchema)
    .query(({ ctx, input }) =>
      getTipaltiDashboardUrl({ userId: ctx.user.id, type: input.type ?? 'setup' })
    ),
});
