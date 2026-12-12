import { TRPCError } from '@trpc/server';
import { claimMerchByKeySchema } from '~/server/schema/merch.schema';
import { claimMerchOrderByKey } from '~/server/services/merch.service';
import { rateLimit } from '~/server/middleware.trpc';
import { protectedProcedure, router, refuseImpersonatedMoney } from '~/server/trpc';
import { usageLimits } from '~/shared/constants/usage-limits';

const toTRPCError = (error: unknown) =>
  new TRPCError({
    code: 'BAD_REQUEST',
    message: error instanceof Error ? error.message : 'Something went wrong.',
  });

export const merchRouter = router({
  claimByKey: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ blockApiKeys: true })
    .use(rateLimit(usageLimits('merch.claim-attempts')))
    .input(claimMerchByKeySchema)
    .mutation(async ({ input, ctx }) => {
      try {
        return await claimMerchOrderByKey({ userId: ctx.user.id, key: input.key });
      } catch (error) {
        throw toTRPCError(error);
      }
    }),
});
