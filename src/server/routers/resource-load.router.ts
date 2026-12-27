import { coverageAudience } from '~/server/services/generation/coverage-source';
import { rateLimit } from '~/server/middleware.trpc';
import { usageLimits } from '~/shared/constants/usage-limits';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import {
  getDownloadStatusSchema,
  getResourceLoadQueueSchema,
  getResourceLoadStateSchema,
  getResourceResidencySchema,
  resourceLoadVersionSchema,
} from '~/server/schema/resource-load.schema';
import {
  estimateResourceLoad,
  getResourceLoadQueue,
  getResourceLoadState,
  submitResourceLoad,
} from '~/server/services/resource-load.service';
import { getResidency } from '~/server/services/resource-residency.service';
import {
  guardedProcedure,
  isFlagProtected,
  protectedProcedure,
  publicProcedure,
  refuseImpersonatedMoney,
  router,
} from '~/server/trpc';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import type { SessionUser } from '~/types/session';
import { isMemberSessionTier } from '~/shared/utils/buzz-membership';

/**
 * Loading a model is a member benefit. Same derivation the generation form uses
 * (`status.tier !== 'free' || isModerator`), stated once here so the two cannot drift.
 *
 * 🔴 Not left to the rate limiter's `limit: 0` free row. That row does refuse a free user, but
 * `rateLimit()` short-circuits entirely for moderators AND in dev/test/preview — so on a preview
 * build the only thing standing between a free account and a free model load would be a middleware
 * that had already returned. This is the gate; the rate limit is the quota.
 */
export function assertCanRequestLoad(user: SessionUser) {
  if (user.isModerator) return;
  if (!isMemberSessionTier(user.tier))
    throw throwAuthorizationError('Loading models is a member benefit.');
}

/**
 * Two windows on one `sharedKey`, meaning different things: the daily entry is entitlement (what a
 * plan includes, by tier), the hourly entry is the cluster's burst cap, flat for every tier.
 */
export const resourceLoadRateLimits = usageLimits('resource-loads.daily', 'resource-loads.hourly');

export const resourceLoadRouter = router({
  /**
   * 🔴 Flag-gated, and not for tidiness. `getState` takes up to 100 version ids and makes one
   * uncached orchestrator call per id, so ungated it is an unauthenticated amplifier: one request,
   * a hundred grain calls, repeatable by anyone. Everyone else reads load state through
   * `getResidency`, which is capped and cached.
   */
  getState: publicProcedure
    .use(isFlagProtected('resourceLoad'))
    .input(getResourceLoadStateSchema)
    .query(async ({ input, ctx }) =>
      getResourceLoadState(input.modelVersionIds, await coverageAudience(ctx.user ?? undefined))
    ),
  getResidency: protectedProcedure
    .use(rateLimit(usageLimits('generation.model-residency-reads')))
    .input(getResourceResidencySchema)
    .query(({ input }) =>
      getResidency({ modelVersionIds: input.modelVersionIds, modelFileIds: input.fileIds })
    ),
  getDownloadStatus: protectedProcedure
    .use(rateLimit(usageLimits('generation.model-download-status-reads')))
    .input(getDownloadStatusSchema)
    .query(({ input }) =>
      getResidency(
        { modelVersionIds: input.modelVersionIds, modelFileIds: input.fileIds },
        { live: true }
      )
    ),
  getQueue: publicProcedure
    .use(isFlagProtected('resourceLoad'))
    .input(getResourceLoadQueueSchema)
    .query(({ input }) => getResourceLoadQueue(input)),
  // Only `protectedProcedure`, so a user who has not finished onboarding still sees a price rather
  // than a dead button.
  estimate: protectedProcedure
    .use(isFlagProtected('resourceLoad'))
    .input(resourceLoadVersionSchema)
    .mutation(async ({ input, ctx }) => {
      assertCanRequestLoad(ctx.user);
      const token = await getOrchestratorToken(ctx.user.id, ctx);
      return estimateResourceLoad({
        modelVersionId: input.modelVersionId,
        token,
        currencies: getAllowedAccountTypes(ctx.features),
      });
    }),
  submit: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('resourceLoad'))
    // `onlyCountSuccess` so a refused purchase — unsupported, already resident, not enough Buzz —
    // does not burn one of the day's loads.
    .use(
      rateLimit(resourceLoadRateLimits, undefined, {
        onlyCountSuccess: true,
        sharedKey: 'resource-load:submit',
      })
    )
    .input(resourceLoadVersionSchema)
    .mutation(async ({ input, ctx }) => {
      assertCanRequestLoad(ctx.user);
      const token = await getOrchestratorToken(ctx.user.id, ctx);
      return submitResourceLoad({
        modelVersionId: input.modelVersionId,
        userId: ctx.user.id,
        token,
        currencies: getAllowedAccountTypes(ctx.features),
      });
    }),
});
