import { usageLimits } from '~/shared/constants/usage-limits';
import {
  claimDailyBoostRewardHandler,
  completeStripeBuzzPurchaseHandler,
  createBuzzTipTransactionHandler,
  getBuzzAccountHandler,
  getBuzzAccountTransactionsHandler,
  getDailyCompensationRewardHandler,
  getTransactionsReportHandler,
  getUserAccountHandler,
  getUserMultipliersHandler,
  getUserTransactionsMultiHandler,
  previewMultiAccountTransactionHandler,
} from '~/server/controllers/buzz.controller';
import { getByIdStringSchema } from '~/server/schema/base.schema';
import {
  claimWatchedAdRewardSchema,
  completeStripeBuzzPurchaseTransactionInput,
  getBuzzAccountSchema,
  getBuzzAccountTransactionsSchema,
  getDailyBuzzCompensationInput,
  getEarnPotentialSchema,
  getTransactionsReportSchema,
  getUserBuzzTransactionsMultiSchema,
  previewMultiAccountTransactionInput,
  userBuzzTransactionInputSchema,
} from '~/server/schema/buzz.schema';
import {
  claimBuzz,
  claimWatchedAdReward,
  getClaimStatus,
  getEarnPotential,
  getPoolForecast,
  getUserBuzzAccountsForDisplay,
} from '~/server/services/buzz.service';
import { edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import { getRewardsBonus } from '~/server/services/buzz-payout';
import { CacheTTL } from '~/server/common/constants';
import {
  guardedProcedure,
  isFlagProtected,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const buzzProcedure = protectedProcedure.use(isFlagProtected('buzz'));

export const buzzRouter = router({
  getUserAccount: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .query(getUserAccountHandler),
  // getBuzzAccount: buzzProcedure.input(getBuzzAccountSchema).query(getBuzzAccountHandler),
  getBuzzAccount: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    // The header and `useBuzz` (client affordability checks) read this: bounded at 2s; the
    // last-good fallback is dark unless BUZZ_BALANCE_SERVE_STALE=true (buzz-balance-display.ts).
    .query(({ ctx }) => getUserBuzzAccountsForDisplay({ userId: ctx.user.id })),
  // TODO.buzz: add another endpoint only available for mods to fetch transactions from other users
  getUserTransactions: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .use(
      // Each page is a multi-second ClickHouse scan, so paging is far cheaper to
      // abuse than the export it shares a data source with.
      rateLimit(usageLimits('account.buzz-transaction-reads'))
    )
    .input(getUserBuzzTransactionsMultiSchema)
    .query(getUserTransactionsMultiHandler),
  tipUser: guardedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.SocialTip, blockApiKeys: true })
    .use(isFlagProtected('buzz'))
    .input(userBuzzTransactionInputSchema)
    .mutation(createBuzzTipTransactionHandler),
  completeStripeBuzzPurchase: buzzProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full, blockApiKeys: true })
    .input(completeStripeBuzzPurchaseTransactionInput)
    .mutation(completeStripeBuzzPurchaseHandler),
  getAccountTransactions: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getBuzzAccountTransactionsSchema)
    .query(getBuzzAccountTransactionsHandler),
  getClaimStatus: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getByIdStringSchema)
    .query(({ input, ctx }) => getClaimStatus({ ...input, userId: ctx.user.id })),
  claim: buzzProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(getByIdStringSchema)
    .mutation(({ input, ctx }) => claimBuzz({ ...input, userId: ctx.user.id })),
  getUserMultipliers: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .query(getUserMultipliersHandler),
  // The site-wide rewards bonus alone (`getUserMultipliers` without the caller's own multipliers):
  // the same for every viewer, so it is edge-cached and shared with signed-in viewers through
  // SHARED_EDGE_CACHE_PROCEDURES. Read by the banner and Buzz notifications on every page; the
  // per-user call stays on the Buzz surfaces that need it. A minute at the edge, so an event's
  // start or end shows within a minute of the per-process event list (itself up to five).
  getRewardsBonus: publicProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(() => getRewardsBonus()),
  claimDailyBoostReward: buzzProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.UserWrite })
    .mutation(claimDailyBoostRewardHandler),
  getEarnPotential: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getEarnPotentialSchema)
    .query(({ input, ctx }) => {
      if (!ctx.user.isModerator) input.userId = ctx.user.id;
      if (!input.username && !input.userId) input.userId = ctx.user.id;
      return getEarnPotential(input);
    }),
  getPoolForecast: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getEarnPotentialSchema)
    .query(({ input, ctx }) => {
      if (!ctx.user.isModerator) input.userId = ctx.user.id;
      if (!input.username && !input.userId) input.userId = ctx.user.id;
      return getPoolForecast(input);
    }),
  getDailyBuzzCompensation: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getDailyBuzzCompensationInput)
    .query(getDailyCompensationRewardHandler),
  claimWatchedAdReward: buzzProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(claimWatchedAdRewardSchema)
    .mutation(({ input, ctx }) =>
      claimWatchedAdReward({ ...input, userId: ctx.user.id, ip: ctx.ip })
    ),
  getTransactionsReport: protectedProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(getTransactionsReportSchema)
    .query(getTransactionsReportHandler),
  // Multi-account transaction endpoints
  previewMultiAccountTransaction: buzzProcedure
    .meta({ requiredScope: TokenScope.BuzzRead })
    .input(previewMultiAccountTransactionInput.omit({ fromAccountId: true }))
    .query(previewMultiAccountTransactionHandler),
});
