import { seesReportListed } from '~/server/utils/report-listed-viewer';
import {
  challengeQuickActionSchema,
  checkEntryEligibilitySchema,
  deleteChallengeSchema,
  moderatorDeleteChallengeSchema,
  getChallengeEventsSchema,
  getChallengeWinnersSchema,
  getCompletedChallengesWithWinnersSchema,
  getInfiniteChallengesSchema,
  getModeratorChallengesSchema,
  getMyChallengesSchema,
  getUpcomingThemesSchema,
  getUserEntryCountSchema,
  getUserUnjudgedEntriesSchema,
  getWinnerCooldownStatusSchema,
  requestReviewSchema,
  toggleChallengeNotifySchema,
  upsertChallengeSchema,
  userChallengeUpsertSchema,
  upsertChallengeEventSchema,
  updateChallengeConfigSchema,
  getJudgeByIdSchema,
  upsertJudgeSchema,
  playgroundGenerateContentSchema,
  playgroundReviewImageSchema,
  playgroundPickWinnersSchema,
  playgroundRunLadderSchema,
  upsertChallengeCategorySchema,
} from '~/server/schema/challenge.schema';
import { getByIdSchema } from '~/server/schema/base.schema';
import type { Context } from '~/server/createContext';
import { getEffectiveBrowsingLevel } from '~/server/games/daily-challenge/challenge-visibility';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { challengeTextQueryLevel } from '~/server/services/semantic-challenge-search.service';
import { z } from 'zod';
import {
  isFlagProtected,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import {
  checkImageEligibility,
  deleteChallenge,
  deleteChallengeEvent,
  deleteUserChallenge,
  endChallengeAndPickWinners,
  getActiveEvents,
  getChallengeEventById,
  getChallengeDetail,
  getChallengeForEdit,
  getChallengeEvents,
  getVisibleChallengeWinners,
  getCompletedChallengesWithWinners,
  getDailyChallenges,
  getInfiniteChallenges,
  getModeratorChallenges,
  getMyChallenges,
  getUpcomingThemes,
  getUserChallengeForEdit,
  getUserEntryCount,
  getUserUnjudgedEntries,
  getWinnerCooldownStatus,
  requestReview,
  upsertChallenge,
  upsertUserChallenge,
  upsertChallengeEvent,
  rescanChallenge,
  rejudgeChallenge,
  voidChallenge,
  getActiveJudges,
  getChallengeSystemConfig,
  updateChallengeSystemConfig,
  getJudgeById,
  upsertJudge,
  playgroundGenerateContent,
  playgroundReviewImage,
  playgroundPickWinners,
  playgroundRunLadder,
} from '~/server/services/challenge.service';
import {
  getChallengeCategoriesFull,
  getJudgingCategoryOptions,
  upsertChallengeCategory,
} from '~/server/services/challenge-category.service';
import { getUserChallengeCreateEligibility } from '~/server/services/challenge-eligibility.service';
import {
  toggleChallengeNotify,
  getTrackedChallengeIds,
} from '~/server/services/challenge-engagement.service';
import { getJudgeCommentForImage } from '~/server/services/challenge-judge-review.service';
import { deriveDomainCurrency } from '~/server/games/daily-challenge/challenge-currency';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import {
  credentialViews,
  isSessionOrFullUserKey,
  ownerOrModeratorViewer,
} from '~/server/auth/full-user-credential';
import { refuseProfaneSearch } from '~/server/utils/refuse-profane-search';

/**
 * A text query gets the semantic search's audit: 'refuse', or the level to search at, which is the
 * request's own unless a minor verdict narrowed it to the safe levels. After such a verdict the
 * viewer's own challenges are held to every gate too (`ownRowsExempt: false`), even when their level
 * was already safe.
 */
async function guardTextQuery(
  input: { query?: string; browsingLevel?: number },
  ctx: Pick<
    Context,
    'features' | 'user' | 'track' | 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'
  >
): Promise<{ browsingLevel: number | undefined; ownRowsExempt?: false } | 'refuse'> {
  const query = input.query?.trim();
  if (!query) return { browsingLevel: input.browsingLevel };
  const effective = getEffectiveBrowsingLevel({
    isGreen: ctx.features.isGreen,
    isLoggedIn: !!ctx.user,
    requested: input.browsingLevel,
  });
  const verdict = await challengeTextQueryLevel({
    query,
    level: effective,
    user: ctx.user,
    asModerator: actsAsModerator(ctx),
    track: ctx.track,
  });
  if (verdict === 'refuse') return 'refuse';
  const browsingLevel = verdict.level === effective ? input.browsingLevel : verdict.level;
  return verdict.narrowed ? { browsingLevel, ownRowsExempt: false } : { browsingLevel };
}

// Router definition
export const challengeRouter = router({
  // Get paginated list of challenges
  getInfinite: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getInfiniteChallengesSchema)
    .use(isFlagProtected('challengePlatform'))
    // The feed searches the text when the semantic search fails, so it refuses the same way.
    .use(refuseProfaneSearch)
    .query(async ({ input, ctx }) => {
      const guard = await guardTextQuery(input, ctx);
      // The feed's search fallback: the page says it was refused, never which check refused it.
      if (guard === 'refuse') return { items: [], nextCursor: undefined, refused: true as const };
      return getInfiniteChallenges({
        ...input,
        ...guard,
        currentUserId: ctx.user?.id,
        isGreen: ctx.features.isGreen,
        canAccessUserChallenges: ctx.features.userChallenges,
      });
    }),

  // Active + next few upcoming daily (System) challenges for the horizontal daily row
  getDaily: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(isFlagProtected('challengePlatform'))
    .query(({ ctx }) =>
      getDailyChallenges({ isGreen: ctx.features.isGreen, viewerId: ctx.user?.id })
    ),

  // Current user's own challenges — entered or created — most-recent-activity first.
  getMyChallenges: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getMyChallengesSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getMyChallenges({ ...input, userId: ctx.user.id, isGreen: ctx.features.isGreen })
    ),

  // Get single challenge by ID (public — sensitive fields stripped)
  getById: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getChallengeDetail(
        input.id,
        ctx.user?.id,
        ctx.features.isGreen,
        ctx.user?.isModerator,
        ctx.features.userChallenges
      )
    ),

  // Get upcoming challenge themes for preview widget
  getUpcomingThemes: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getUpcomingThemesSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input }) => getUpcomingThemes(input.count)),

  // Get challenge winners
  getWinners: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getChallengeWinnersSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getVisibleChallengeWinners({
        challengeId: input.challengeId,
        browsingLevel: input.browsingLevel,
        isGreen: ctx.features.isGreen,
        viewerId: ctx.user?.id,
        isModerator: ctx.user?.isModerator ?? false,
        canAccessUserChallenges: ctx.features.userChallenges,
      })
    ),

  // Get completed challenges with inline winners for previous winners page
  getCompletedWithWinners: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getCompletedChallengesWithWinnersSchema)
    .use(isFlagProtected('challengePlatform'))
    .use(refuseProfaneSearch)
    .query(async ({ input, ctx }) => {
      const guard = await guardTextQuery(input, ctx);
      if (guard === 'refuse') return { items: [], nextCursor: undefined };
      return getCompletedChallengesWithWinners({
        ...input,
        ...guard,
        isGreen: ctx.features.isGreen,
        currentUserId: ctx.user?.id,
        canAccessUserChallenges: ctx.features.userChallenges,
      });
    }),

  // Get winner cooldown status for current user on a challenge
  getWinnerCooldownStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getWinnerCooldownStatusSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) => getWinnerCooldownStatus(input.challengeId, ctx.user.id)),

  // Get current user's entry count for a challenge
  getUserEntryCount: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getUserEntryCountSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) => getUserEntryCount(input.challengeId, ctx.user.id)),

  // Toggle "notify me" tracking on a challenge
  toggleNotify: protectedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite, blockApiKeys: true })
    .input(toggleChallengeNotifySchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) => toggleChallengeNotify({ ...input, userId: ctx.user.id })),

  // Challenge ids the current user is tracking (open challenges only)
  getTrackedIds: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(isFlagProtected('challengePlatform'))
    .query(({ ctx }) => getTrackedChallengeIds(ctx.user.id)),

  // Pay to guarantee entries get reviewed by the AI judge
  requestReview: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.SocialWrite, blockApiKeys: true })
    .input(requestReviewSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) =>
      requestReview(input.challengeId, input.imageIds, ctx.user.id, ctx.features.userChallenges)
    ),

  // Get user's unjudged entries for paid review selection
  getUserUnjudgedEntries: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getUserUnjudgedEntriesSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) => getUserUnjudgedEntries(input.challengeId, ctx.user.id)),

  // Check image eligibility for a challenge
  checkEntryEligibility: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(checkEntryEligibilitySchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input }) => checkImageEligibility(input.challengeId, input.imageIds)),

  // Moderator: Get full challenge detail for editing (includes sensitive fields)
  getForEdit: moderatorProcedure
    .input(getByIdSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getChallengeForEdit(input.id, { seesReportListed: seesReportListed(ctx) })
    ),

  // User: create-eligibility status for the create page (non-throwing; mirrors the create gate).
  // Read-only and returns only the caller's own score/limits, so it is NOT behind `userChallenges`:
  // that flag evaluates to false in static tRPC middleware for non-mods (availability ['mod']) even
  // when the page's SSR gate lets them in via Flipt, which would FORBIDDEN this query and hide the
  // requirements card. The write path (upsertUserChallenge) keeps the `userChallenges` guard.
  getCreateEligibility: protectedProcedure
    .use(isFlagProtected('challengePlatform'))
    .query(({ ctx }) => getUserChallengeCreateEligibility(ctx.user.id)),

  // User: fetch own Scheduled challenge for editing (owner/moderator-guarded in the service).
  getUserChallengeForEdit: protectedProcedure
    .input(getByIdSchema)
    .use(isFlagProtected('challengePlatform'))
    .use(isFlagProtected('userChallenges'))
    .query(({ input, ctx }) =>
      getUserChallengeForEdit({
        id: input.id,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
      })
    ),

  // Moderator: Get all challenges (including drafts)
  getModeratorList: moderatorProcedure
    .input(getModeratorChallengesSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input }) => getModeratorChallenges(input)),

  // Moderator: Create or update a challenge
  upsert: moderatorProcedure
    .input(upsertChallengeSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) => upsertChallenge({ ...input, userId: ctx.user.id })),

  // User: Create or update a user-owned challenge.
  // Eligibility (score + standing + tier cap), ownership, and edit-locks are enforced
  // in the service (upsertUserChallenge). Dark behind the `userChallenges` flag.
  upsertUserChallenge: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.SocialWrite, blockApiKeys: true })
    .input(userChallengeUpsertSchema)
    .use(isFlagProtected('challengePlatform'))
    .use(isFlagProtected('userChallenges'))
    .mutation(({ input, ctx }) =>
      upsertUserChallenge({
        ...input,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        buzzType: input.buzzType ?? deriveDomainCurrency(ctx.features.isGreen),
      })
    ),

  // User: delete own Scheduled, entry-free challenge (refunds escrowed prize). Owner/status guards
  // enforced in the service.
  deleteUserChallenge: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.SocialWrite, blockApiKeys: true })
    .input(getByIdSchema)
    .use(isFlagProtected('challengePlatform'))
    .use(isFlagProtected('userChallenges'))
    .mutation(({ input, ctx }) => deleteUserChallenge({ id: input.id, userId: ctx.user.id })),

  // Moderator: End challenge early and pick winners
  endAndPickWinners: moderatorProcedure
    .input(challengeQuickActionSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => endChallengeAndPickWinners(input.id)),

  // Moderator: Void/cancel a challenge without picking winners
  voidChallenge: moderatorProcedure
    .input(challengeQuickActionSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => voidChallenge(input.id, 'moderator')),

  // Moderator: Re-run the content scan (moderated text + cover image) for a challenge
  rescan: moderatorProcedure
    .input(challengeQuickActionSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) =>
      rescanChallenge({
        id: input.id,
        moderatorId: ctx.user.id,
        csamReview: !!ctx.features?.csamReports,
      })
    ),

  rejudge: moderatorProcedure
    .input(challengeQuickActionSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) => rejudgeChallenge({ id: input.id, moderatorId: ctx.user.id })),

  // Active judges for the challenge form dropdowns. Any authenticated user may call it; the service
  // returns the full list (with sensitive fields) to moderators and the public, SFW-selectable subset
  // to everyone else, based on the real ctx.user.isModerator.
  getJudges: protectedProcedure
    .use(isFlagProtected('challengePlatform'))
    .query(({ ctx }) => getActiveJudges({ isModerator: !!ctx.user.isModerator })),

  // Active judging categories for the challenge form picker (key/label/group/criteria only).
  getJudgingCategories: protectedProcedure
    .use(isFlagProtected('challengePlatform'))
    .query(() => getJudgingCategoryOptions()),

  // Moderator: full category library incl. server-only rubric text (playground Categories tab).
  getChallengeCategories: moderatorProcedure
    .use(isFlagProtected('challengePlatform'))
    .query(() => getChallengeCategoriesFull()),

  // Moderator: create/update a category library row.
  upsertChallengeCategory: moderatorProcedure
    .use(isFlagProtected('challengePlatform'))
    .input(upsertChallengeCategorySchema)
    .mutation(({ input }) => upsertChallengeCategory(input)),

  // Moderator: Get system challenge config
  getSystemConfig: moderatorProcedure
    .use(isFlagProtected('challengePlatform'))
    .query(() => getChallengeSystemConfig()),

  // Moderator: Update system challenge config
  updateSystemConfig: moderatorProcedure
    .input(updateChallengeConfigSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => updateChallengeSystemConfig(input)),

  // Moderator: Delete a challenge
  delete: moderatorProcedure
    .input(moderatorDeleteChallengeSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => deleteChallenge(input.id, { force: input.force })),

  // Public: Get active challenge events for featured section
  getActiveEvents: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(isFlagProtected('challengePlatform'))
    .query(({ ctx }) =>
      getActiveEvents(
        { isGreen: ctx.features.isGreen, viewerId: ctx.user?.id },
        ctx.features.userChallenges
      )
    ),

  // Public: Get single event by ID
  getEventById: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ id: z.number() }))
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getChallengeEventById(
        input.id,
        { isGreen: ctx.features.isGreen, viewerId: ctx.user?.id },
        ctx.features.userChallenges
      )
    ),

  // Moderator: Get all challenge events
  getEvents: moderatorProcedure
    .input(getChallengeEventsSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getChallengeEvents(input, { seesReportListed: seesReportListed(ctx) })
    ),

  // Moderator: Create or update a challenge event
  upsertEvent: moderatorProcedure
    .input(upsertChallengeEventSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) => upsertChallengeEvent({ ...input, userId: ctx.user.id })),

  // Moderator: Delete a challenge event
  deleteEvent: moderatorProcedure
    .input(deleteChallengeSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => deleteChallengeEvent(input.id)),

  // Public: Get judge's comment on a specific image
  getJudgeComment: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ imageId: z.number(), judgeUserId: z.number() }))
    .use(isFlagProtected('challengePlatform'))
    .query(({ input, ctx }) =>
      getJudgeCommentForImage({
        ...input,
        userId: ownerOrModeratorViewer(ctx)?.id,
        isModerator: credentialViews(ctx).asModerator,
        ownerSeesHeld: isSessionOrFullUserKey(ctx),
      })
    ),

  // --- Judge Playground ---

  // Moderator: Get a single judge by ID with all prompt fields
  getJudgeById: moderatorProcedure
    .input(getJudgeByIdSchema)
    .use(isFlagProtected('challengePlatform'))
    .query(({ input }) => getJudgeById(input.id)),

  // Moderator: Create or update a judge
  upsertJudge: moderatorProcedure
    .input(upsertJudgeSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) => upsertJudge({ ...input, userId: input.userId ?? ctx.user.id })),

  // Moderator: Playground — generate content
  playgroundGenerateContent: moderatorProcedure
    .input(playgroundGenerateContentSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => playgroundGenerateContent(input)),

  // Moderator: Playground — review image
  playgroundReviewImage: moderatorProcedure
    .input(playgroundReviewImageSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input, ctx }) =>
      playgroundReviewImage({ ...input, csamReview: !!ctx.features?.csamReports })
    ),

  // Moderator: Playground — dry-run the pairwise ladder over a real field. Writes nothing, but
  // every comparison is a paid LLM call, so it stays behind moderatorProcedure.
  playgroundRunLadder: moderatorProcedure
    .input(playgroundRunLadderSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => playgroundRunLadder(input)),

  // Moderator: Playground — pick winners
  playgroundPickWinners: moderatorProcedure
    .input(playgroundPickWinnersSchema)
    .use(isFlagProtected('challengePlatform'))
    .mutation(({ input }) => playgroundPickWinners(input)),
});
