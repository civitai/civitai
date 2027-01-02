import { usageLimits } from '~/shared/constants/usage-limits';
import {
  cancelCrucibleHandler,
  removeCrucibleEntryHandler,
  ownerRemoveCrucibleEntryHandler,
  getFlaggedCrucibleEntriesHandler,
  reviewFlaggedCrucibleEntryHandler,
  takeDownCrucibleHandler,
  withdrawCrucibleEntryHandler,
  updateCrucibleHandler,
  setCrucibleStartingImagesHandler,
  getCrucibleStartingImagesHandler,
  checkEntryEligibilityHandler,
  getCreateEligibilityHandler,
  getJudgeEligibilityHandler,
  createCrucibleHandler,
  createEntryPostHandler,
  dismissJudgingPairHandler,
  restoreJudgingEntryHandler,
  getCrucibleByIdHandler,
  getCrucibleEntriesHandler,
  getFeaturedCrucibleHandler,
  getInfiniteCruciblesHandler,
  getJudgesCountHandler,
  getJudgeStatsHandler,
  getJudgingPairHandler,
  getJudgingSuggestionsHandler,
  getMinVotesToPlaceHandler,
  getRequiredModelsHandler,
  getJudgingProgressHandler,
  getJudgingStatusesHandler,
  getUserActiveCruciblesHandler,
  getUserCrucibleStatsHandler,
  submitEntryHandler,
  submitVoteHandler,
  toggleCrucibleFollowHandler,
} from '~/server/controllers/crucible.controller';
import { rateLimit } from '~/server/middleware.trpc';
import {
  checkCrucibleEntryEligibilitySchema,
  createEntryPostSchema,
  getCrucibleEntriesSchema,
  cancelCrucibleSchema,
  removeCrucibleEntrySchema,
  ownerRemoveCrucibleEntrySchema,
  getFlaggedCrucibleEntriesSchema,
  reviewFlaggedCrucibleEntrySchema,
  takeDownCrucibleSchema,
  withdrawCrucibleEntrySchema,
  updateCrucibleSchema,
  setCrucibleStartingImagesSchema,
  getCrucibleStartingImagesSchema,
  createCrucibleInputSchema,
  getCrucibleByIdSchema,
  getCrucibleRequiredModelsSchema,
  getJudgingProgressSchema,
  getJudgingStatusesSchema,
  getCruciblesInfiniteSchema,
  getFeaturedCrucibleSchema,
  getJudgesCountSchema,
  getJudgeStatsSchema,
  getJudgingPairSchema,
  getJudgingSuggestionsSchema,
  getUserActiveCruciblesSchema,
  getUserCrucibleStatsSchema,
  setCrucibleEventTagsSchema,
  submitEntrySchema,
  submitVoteSchema,
  toggleCrucibleFollowSchema,
  dismissJudgingPairSchema,
  restoreJudgingEntrySchema,
} from '~/server/schema/crucible.schema';
import { getFollowedCrucibleIds } from '~/server/services/crucible-engagement.service';
import { getCrucibleEventTags, setCrucibleEventTags } from '~/server/services/crucible.service';
import {
  guardedProcedure,
  isFlagProtected,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';

export const crucibleRouter = router({
  getInfinite: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getCruciblesInfiniteSchema)
    .query(getInfiniteCruciblesHandler),

  getById: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleByIdSchema)
    .query(getCrucibleByIdHandler),

  getEntries: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleEntriesSchema)
    .query(getCrucibleEntriesHandler),

  getStartingImages: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleStartingImagesSchema)
    .query(getCrucibleStartingImagesHandler),

  getRequiredModels: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleRequiredModelsSchema)
    .query(getRequiredModelsHandler),

  getMinVotesToPlace: protectedProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleByIdSchema)
    .query(getMinVotesToPlaceHandler),

  getCreateEligibility: protectedProcedure
    .use(isFlagProtected('crucible'))
    .query(getCreateEligibilityHandler),

  getJudgeEligibility: protectedProcedure
    .use(isFlagProtected('crucible'))
    .query(getJudgeEligibilityHandler),

  create: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('crucible'))
    .input(createCrucibleInputSchema)
    .mutation(createCrucibleHandler),

  createEntryPost: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(createEntryPostSchema)
    .mutation(createEntryPostHandler),

  checkEntryEligibility: protectedProcedure
    .use(isFlagProtected('crucible'))
    .input(checkCrucibleEntryEligibilitySchema)
    .query(checkEntryEligibilityHandler),

  submitEntry: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('crucible'))
    .input(submitEntrySchema)
    .mutation(submitEntryHandler),

  getJudgingPair: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-reads')))
    .input(getJudgingPairSchema)
    .query(getJudgingPairHandler),

  getJudgingProgress: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-reads')))
    .input(getJudgingProgressSchema)
    .query(getJudgingProgressHandler),

  // protectedProcedure: a read on the feed, so a muted user must not get FORBIDDEN here.
  getJudgingStatuses: protectedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-statuses')))
    .input(getJudgingStatusesSchema)
    .query(getJudgingStatusesHandler),

  submitVote: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-actions')))
    .input(submitVoteSchema)
    .mutation(submitVoteHandler),

  dismissJudgingPair: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-actions')))
    .input(dismissJudgingPairSchema)
    .mutation(dismissJudgingPairHandler),

  restoreJudgingEntry: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(rateLimit(usageLimits('crucibles.judging-actions')))
    .input(restoreJudgingEntrySchema)
    .mutation(restoreJudgingEntryHandler),

  cancel: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('crucible'))
    .input(cancelCrucibleSchema)
    .mutation(cancelCrucibleHandler),

  takeDown: moderatorProcedure
    .use(isFlagProtected('crucible'))
    .input(takeDownCrucibleSchema)
    .mutation(takeDownCrucibleHandler),

  removeEntry: moderatorProcedure
    .use(isFlagProtected('crucible'))
    .input(removeCrucibleEntrySchema)
    .mutation(removeCrucibleEntryHandler),

  ownerRemoveEntry: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(ownerRemoveCrucibleEntrySchema)
    .mutation(ownerRemoveCrucibleEntryHandler),

  getFlaggedEntries: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(getFlaggedCrucibleEntriesSchema)
    .query(getFlaggedCrucibleEntriesHandler),

  reviewFlaggedEntry: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(reviewFlaggedCrucibleEntrySchema)
    .mutation(reviewFlaggedCrucibleEntryHandler),

  withdrawEntry: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('crucible'))
    .input(withdrawCrucibleEntrySchema)
    .mutation(withdrawCrucibleEntryHandler),

  update: guardedProcedure
    .use(refuseImpersonatedMoney)
    .use(isFlagProtected('crucible'))
    .input(updateCrucibleSchema)
    .mutation(updateCrucibleHandler),

  setStartingImages: guardedProcedure
    .use(isFlagProtected('crucible'))
    .use(isFlagProtected('crucibleStartingImages'))
    .input(setCrucibleStartingImagesSchema)
    .mutation(setCrucibleStartingImagesHandler),

  getUserStats: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(getUserCrucibleStatsSchema)
    .query(getUserCrucibleStatsHandler),

  getUserActiveCrucibles: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(getUserActiveCruciblesSchema)
    .query(getUserActiveCruciblesHandler),

  getFeatured: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getFeaturedCrucibleSchema)
    .query(getFeaturedCrucibleHandler),

  getJudgesCount: publicProcedure
    .use(isFlagProtected('crucible'))
    .input(getJudgesCountSchema)
    .query(getJudgesCountHandler),

  getJudgeStats: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(getJudgeStatsSchema)
    .query(getJudgeStatsHandler),

  getJudgingSuggestions: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(getJudgingSuggestionsSchema)
    .query(getJudgingSuggestionsHandler),

  toggleFollow: guardedProcedure
    .use(isFlagProtected('crucible'))
    .input(toggleCrucibleFollowSchema)
    .mutation(toggleCrucibleFollowHandler),

  // Event tags are moderator data: no row sent to a non-moderator may carry them.
  getEventTags: moderatorProcedure
    .use(isFlagProtected('crucible'))
    .input(getCrucibleByIdSchema)
    .query(({ input }) => getCrucibleEventTags(input.id)),

  setEventTags: moderatorProcedure
    .use(isFlagProtected('crucible'))
    .input(setCrucibleEventTagsSchema)
    .mutation(({ input }) => setCrucibleEventTags(input)),

  getFollowedIds: protectedProcedure
    .use(isFlagProtected('crucible'))
    .query(({ ctx }) => getFollowedCrucibleIds(ctx.user.id)),
});
