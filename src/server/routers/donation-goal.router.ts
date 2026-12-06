import { donateToGoalInput } from '~/server/schema/donation-goal.schema';
import { donateToGoal } from '~/server/services/donation-goal.service';
import { ACTION_UNAVAILABLE_WHILE_IMPERSONATING } from '~/server/auth/refuse-while-impersonating';
import { protectedProcedure, rejectImpersonation, router } from '~/server/trpc';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { TokenScope } from '~/shared/constants/token-scope.constants';

export const donationGoalRouter = router({
  donate: protectedProcedure
    .meta({ requiredScope: TokenScope.SocialTip, blockApiKeys: true })
    .use(rejectImpersonation(ACTION_UNAVAILABLE_WHILE_IMPERSONATING))
    .input(donateToGoalInput)
    .mutation(({ input, ctx }) => {
      return donateToGoal({
        ...input,
        userId: ctx.user.id,
        buzzType: getAllowedAccountTypes(ctx.features)[0],
      });
    }),
});
