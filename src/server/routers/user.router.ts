import { usageLimits } from '~/shared/constants/usage-limits';
import { TRPCError } from '@trpc/server';
import {
  checkUserNotificationsHandler,
  claimCosmeticHandler,
  completeOnboardingHandler,
  deleteUserHandler,
  deleteUserPaymentMethodHandler,
  dismissAlertHandler,
  restoreAlertHandler,
  restoreUserHandler,
  getAllUsersHandler,
  getCreatorsHandler,
  getLeaderboardHandler,
  getNotificationSettingsHandler,
  getSelfStatusHandler,
  getUserBookmarkCollectionsHandler,
  getUserByIdHandler,
  getUserSearchHydrationHandler,
  getUserCosmeticsHandler,
  getUserCreatorHandler,
  getUserEngagedModelsByIdsHandler,
  getUserEngagedModelVersionsHandler,
  getUserFeatureFlagsHandler,
  getUserFollowingListHandler,
  getFollowsMeHandler,
  getUserListHandler,
  getUserListsHandler,
  getUsernameAvailableHandler,
  getUserPaymentMethodsHandler,
  getUserPurchasedRewardsHandler,
  getBanContentPreviewHandler,
  getUserSettingsHandler,
  getUserTagsHandler,
  setLeaderboardEligibilityHandler,
  setEventPointsExclusionHandler,
  setUserSettingHandler,
  toggleArticleEngagementHandler,
  toggleBanHandler,
  toggleBountyEngagementHandler,
  toggleFavoriteHandler,
  toggleFollowUserHandler,
  toggleMuteHandler,
  toggleNotifyModelHandler,
  toggleUserFeatureFlagHandler,
  updateUserHandler,
  userByReferralCodeHandler,
  userRewardDetailsHandler,
} from '~/server/controllers/user.controller';
import { createToken } from '~/server/integrations/integration-token';
import { getAllQuerySchema, getByIdSchema } from '~/server/schema/base.schema';
import { paymentMethodDeleteInput } from '~/server/schema/stripe.schema';
import {
  deleteUserSchema,
  dismissAlertSchema,
  restoreAlertSchema,
  restoreUserSchema,
  getAllUsersInput,
  getEngagedModelsByIdsSchema,
  getByUsernameSchema,
  getUsageLimitsSchema,
  getUserByUsernameSchema,
  getUserCosmeticsSchema,
  getUserListSchema,
  getUserTagsSchema,
  setLeaderboardEligbilitySchema,
  setUserSettingsInput,
  getBanContentPreviewSchema,
  toggleBanUserSchema,
  toggleMuteSchema,
  toggleFavoriteInput,
  toggleFeatureInputSchema,
  toggleFollowUserSchema,
  toggleModelEngagementInput,
  toggleUserArticleEngagementSchema,
  toggleUserBountyEngagementSchema,
  updateBrowsingModeSchema,
  updateContentSettingsSchema,
  userByReferralCodeSchema,
  userOnboardingSchema,
  userUpdateSchema,
  requestEmailChangeSchema,
  verifyEmailChangeSchema,
  validateEmailTokenSchema,
  getUserSearchHydrationSchema,
  toggleBookmarkedSongSchema,
} from '~/server/schema/user.schema';
import {
  cosmeticStatus,
  equipCosmetic,
  getUserArticleEngagements,
  getUserBookmarkedArticles,
  getUserBookmarkedModels,
  getUserBookmarkedSongs,
  getUserBountyEngagements,
  removeAllContent,
  requestAdToken,
  toggleBookmarkedArticle,
  toggleBookmarkedSong,
  updateContentSettings,
  updateUserById,
} from '~/server/services/user.service';
import {
  requestEmailChange,
  sendEmailVerification,
  confirmEmailChange,
  validateEmailChangeToken,
} from '~/server/services/email-verification.service';
import {
  guardedProcedure,
  guardedProcedureAllowUnverifiedEmail,
  isFlagProtected,
  middleware,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  refuseImpersonatedMoney,
  router,
  verifiedProcedure,
} from '~/server/trpc';
import { CacheTTL } from '~/server/common/constants';
import { edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import { refreshSession } from '~/server/auth/session-invalidation';
import { handleLogError } from '~/server/utils/errorHandling';
import { createTipaltiPayee } from '~/server/services/user-payment-configuration.service';
import { addSystemPermission } from '~/server/services/system-cache';
import { createNotification } from '~/server/services/notification.service';
import { NotificationCategory, OnboardingSteps } from '~/server/common/enums';
import type { UserOnboardingSchema } from '~/server/schema/user.schema';
import { invalidateSubscriptionCaches } from '~/server/utils/subscription.utils';
import { dbRead } from '~/server/db/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { getUsageLimits, USAGE_LIMITS_SCOPES } from '~/server/services/usage-limits.service';
import { getActiveLimits } from '~/server/utils/active-rate-limits';
import { userCreatorEdgeTag } from '~/server/services/user-creator.service';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { credentialViews } from '~/server/auth/full-user-credential';

/**
 * A moderator's `getCreator` answer carries the moderator-only fields unmasked
 * (`getUserCreatorHandler`), while `edgeCacheIt` caches by URL, which does not carry the caller:
 * moderator-only responses must not be shared-cached. So the moderator's request skips the edge
 * cache: no public TTL, no Cache-Tag, no tagged-URL record. Everyone else's answer is the same for
 * every caller and stays edge-cached.
 *
 * The shape of `leaderboard.router.ts`'s `skipEdgeCacheForModerators` (its comment has the why):
 * `.use()` it BEFORE `edgeCacheIt` (which reads `skip` before `next()`), and COPY `ctx.cache` so
 * the skip does not escape to other procedures of the same request and `edgeCacheIt`'s writes stay
 * off the root context `responseMeta` builds the headers from. Defined here, not imported, because
 * src/server/__tests__/edge-cache-identity.guard.test.ts recognises a caller-aware opt-out only as a
 * middleware defined in the router's own file.
 */
const skipEdgeCacheForModerators = middleware(({ ctx, next }) => {
  if (!ctx.cache || !ctx.user?.isModerator) return next();

  return next({ ctx: { ...ctx, cache: { ...ctx.cache, skip: true } } });
});

// The payment-configuration grant opens the staff menu on another user's profile; acting on another
// account still needs a moderator.
const ENABLE_TIPALTI_MESSAGE = 'Only a moderator can enable Tipalti.';
const OTHER_USER_PAYMENTS_MESSAGE = "You can't manage another user's payment settings.";
const assertOwnOrModerator = (user: { id: number; isModerator?: boolean | null }, id: number) => {
  if (id !== user.id && !user.isModerator)
    throw new TRPCError({ code: 'FORBIDDEN', message: OTHER_USER_PAYMENTS_MESSAGE });
};

export const userRouter = router({
  getCreator: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getUserByUsernameSchema)
    .use(skipEdgeCacheForModerators)
    .use(
      edgeCacheIt({
        ttl: CacheTTL.sm,
        tags: (input) =>
          [
            input?.id ? userCreatorEdgeTag(input.id) : undefined,
            input?.username ? userCreatorEdgeTag(input.username) : undefined,
          ].filter(Boolean) as string[],
      })
    )
    .query(getUserCreatorHandler),
  getAll: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getAllUsersInput)
    .query(getAllUsersHandler),
  usernameAvailable: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByUsernameSchema)
    .query(getUsernameAvailableHandler),
  getById: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByIdSchema)
    .query(getUserByIdHandler),
  getUsageLimits: protectedProcedure
    .meta({ anyOfScopes: USAGE_LIMITS_SCOPES })
    .input(getUsageLimitsSchema)
    .query(({ ctx, input }) =>
      getUsageLimits({
        user: ctx.user,
        req: ctx.req,
        tokenScope: ctx.tokenScope,
        ids: input?.ids,
      })
    ),
  getActiveLimits: protectedProcedure
    .meta({ anyOfScopes: USAGE_LIMITS_SCOPES })
    .query(({ ctx }) => getActiveLimits(ctx.user.id)),
  getUsageLimitTiers: publicProcedure.query(async () => {
    const { getUsageLimitTierTable } = await import('~/server/services/usage-limit-config.service');
    return getUsageLimitTierTable();
  }),
  /** Buzz spent through apps today against the per-user cap; `null` where apps are off. */
  getAppBuzzUsage: protectedProcedure.meta({ blockApiKeys: true }).query(async ({ ctx }) => {
    const { getMyAppBuzzToday } = await import('~/server/services/blocks/app-buzz-usage.service');
    return getMyAppBuzzToday(ctx.user);
  }),
  /** The running app's paused-at-the-cap state; `null` where apps or the upgrade prompt are off. */
  getAppBuzzCap: protectedProcedure.meta({ blockApiKeys: true }).query(async ({ ctx }) => {
    const { getMyAppBuzzCap } = await import('~/server/services/blocks/app-buzz-usage.service');
    return getMyAppBuzzCap(ctx.user);
  }),
  /** Continue on your own Buzz past your plan's daily app cap, for the rest of the UTC day. */
  optInAppBuzzToday: protectedProcedure.meta({ blockApiKeys: true }).mutation(async ({ ctx }) => {
    const { optInAppBuzzToday } = await import('~/server/services/blocks/app-buzz-usage.service');
    return optInAppBuzzToday(ctx.user);
  }),
  /** The user's free generation allowance per free-tier model, from the orchestrator. */
  getOrchestrationFreeUsage: protectedProcedure
    .meta({ blockApiKeys: true })
    .query(async ({ ctx }) => {
      const { getMyOrchestrationFreeUsage } = await import(
        '~/server/services/orchestrator/free-tier-usage.service'
      );
      return getMyOrchestrationFreeUsage(ctx.user, ctx);
    }),
  getSearchHydration: publicProcedure
    .input(getUserSearchHydrationSchema)
    .query(getUserSearchHydrationHandler),
  getSelfStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getSelfStatusHandler),
  getEngagedModelsByIds: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getEngagedModelsByIdsSchema)
    .query(getUserEngagedModelsByIdsHandler),
  getEngagedModelVersions: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByIdSchema)
    .query(getUserEngagedModelVersionsHandler),
  getFollowingUsers: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getUserFollowingListHandler),
  getFollowsMe: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByIdSchema)
    .query(getFollowsMeHandler),
  // getHiddenUsers: protectedProcedure.query(getUserHiddenListHandler),
  getTags: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getUserTagsSchema.optional())
    .query(getUserTagsHandler),
  getCreators: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getAllQuerySchema.partial())
    .query(getCreatorsHandler),
  getNotificationSettings: protectedProcedure
    .meta({ requiredScope: TokenScope.NotificationsRead })
    .query(getNotificationSettingsHandler),
  getLists: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByUsernameSchema)
    .query(getUserListsHandler),
  getList: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getUserListSchema)
    .query(getUserListHandler),
  getLeaderboard: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getAllQuerySchema)
    .query(getLeaderboardHandler),
  getCosmetics: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getUserCosmeticsSchema.optional())
    .query(getUserCosmeticsHandler),
  checkNotifications: protectedProcedure
    .meta({ requiredScope: TokenScope.NotificationsRead })
    .query(checkUserNotificationsHandler),
  update: guardedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(userUpdateSchema)
    .mutation(updateUserHandler),
  requestEmailChange: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite, blockApiKeys: true })
    .input(requestEmailChangeSchema)
    .use(rateLimit(usageLimits('account.email-changes')))
    .mutation(async ({ input, ctx }) => {
      return requestEmailChange(ctx.user.id, input.newEmail);
    }),
  // `protectedProcedure`, deliberately NOT `guardedProcedure`: the accounts that need this are exactly
  // the ones `guardedProcedure` now refuses.
  resendEmailVerification: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .use(rateLimit(usageLimits('account.verification-emails')))
    .mutation(async ({ ctx }) => {
      return sendEmailVerification(ctx.user.id);
    }),
  validateEmailToken: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(validateEmailTokenSchema)
    .query(async ({ input }) => {
      return validateEmailChangeToken(input.token);
    }),
  verifyEmailChange: publicProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(verifyEmailChangeSchema)
    .mutation(async ({ input }) => {
      return confirmEmailChange(input.token);
    }),
  // A browsing preference, not a content action.
  updateBrowsingMode: guardedProcedureAllowUnverifiedEmail
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(updateBrowsingModeSchema)
    .mutation(async ({ input, ctx }) => {
      await updateUserById({
        id: ctx.user.id,
        data: input,
        updateSource: 'updateBrowsingMode',
      });
      // Same shape as the controller sites: the row is written above, so an unreachable cache redis
      // must not turn a committed write into a 500 the client retries. Best-effort + logged.
      await refreshSession(ctx.user.id, { caller: 'browsing-mode' }).catch(handleLogError);
    }),
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .input(deleteUserSchema)
    .mutation(deleteUserHandler),
  toggleFavorite: protectedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleFavoriteInput)
    .mutation(toggleFavoriteHandler),
  toggleNotifyModel: protectedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleModelEngagementInput)
    .mutation(toggleNotifyModelHandler),
  completeOnboardingStep: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite, blockApiKeys: true })
    .input(userOnboardingSchema)
    // Belt and braces on the ONE step that can send mail to a caller-chosen address. The handler only
    // sends on a first completion, so the primitive is closed there; this bounds the residual if that
    // condition is ever loosened, and it is scoped to the Profile step so a user retrying a username
    // — or completing the other three steps — never meets it.
    .use(
      rateLimit(
        usageLimits('account.onboarding-profile'),
        (input: UserOnboardingSchema) => input.step === OnboardingSteps.Profile
      )
    )
    .mutation(completeOnboardingHandler),
  toggleFollow: verifiedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleFollowUserSchema)
    .mutation(toggleFollowUserHandler),
  toggleMute: moderatorProcedure.input(toggleMuteSchema).mutation(toggleMuteHandler),
  toggleBan: moderatorProcedure.input(toggleBanUserSchema).mutation(toggleBanHandler),
  getBanContentPreview: moderatorProcedure
    .input(getBanContentPreviewSchema)
    .query(getBanContentPreviewHandler),
  restoreAccount: moderatorProcedure.input(restoreUserSchema).mutation(restoreUserHandler),
  getToken: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(({ ctx }) => ({ token: createToken(ctx.user.id) })),
  removeAllContent: moderatorProcedure.input(getByIdSchema).mutation(async ({ input, ctx }) => {
    // `actorUserId` is threaded so the App Blocks storage purge this now triggers
    // records WHO ordered the wipe. The other caller of `removeAllContent`
    // (`/api/mod/remove-all-content`, a secret-authed WebhookEndpoint) has no user
    // identity and correctly passes none.
    const result = await removeAllContent({ ...input, actorUserId: ctx.user.id });
    ctx.track.userActivity({ type: 'RemoveContent', targetUserId: input.id });
    return { incomplete: result.incomplete };
  }),
  getArticleEngagement: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) => getUserArticleEngagements({ userId: ctx.user.id })),
  getBookmarkedArticles: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) => getUserBookmarkedArticles({ userId: ctx.user.id })),
  getBookmarkedModels: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) => getUserBookmarkedModels({ userId: ctx.user.id })),
  getBookmarkedSongs: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) =>
      getUserBookmarkedSongs({
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        canUseMusic: ctx.features.music,
      })
    ),
  getBountyEngagement: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(({ ctx }) => getUserBountyEngagements({ userId: ctx.user.id })),
  toggleArticleEngagement: verifiedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleUserArticleEngagementSchema)
    .mutation(toggleArticleEngagementHandler),
  toggleBookmarkedArticle: verifiedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(getByIdSchema)
    .mutation(({ ctx, input }) =>
      toggleBookmarkedArticle({
        articleId: input.id,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
      })
    ),
  toggleBookmarkedSong: verifiedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleBookmarkedSongSchema)
    .mutation(({ ctx, input }) =>
      toggleBookmarkedSong({
        songId: input.id,
        setTo: input.setTo,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        canUseMusic: ctx.features.music,
        ownerView: credentialViews(ctx).asOwner,
      })
    ),
  toggleBountyEngagement: verifiedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(toggleUserBountyEngagementSchema)
    .mutation(toggleBountyEngagementHandler),
  userByReferralCode: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(userByReferralCodeSchema)
    .query(userByReferralCodeHandler),
  userRewardDetails: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(userRewardDetailsHandler),
  cosmeticStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(getByIdSchema)
    .query(({ ctx, input }) => cosmeticStatus({ userId: ctx.user.id, id: input.id })),
  claimCosmetic: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(getByIdSchema)
    .mutation(claimCosmeticHandler),
  equipCosmetic: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(getByIdSchema)
    .mutation(({ ctx, input }) => equipCosmetic({ userId: ctx.user.id, cosmeticId: input.id })),
  getPaymentMethods: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(getUserPaymentMethodsHandler),
  deletePaymentMethod: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .input(paymentMethodDeleteInput)
    .mutation(deleteUserPaymentMethodHandler),
  getFeatureFlags: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getUserFeatureFlagsHandler),
  toggleFeature: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(toggleFeatureInputSchema)
    .mutation(toggleUserFeatureFlagHandler),
  getSettings: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getUserSettingsHandler),
  setSettings: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(setUserSettingsInput)
    .mutation(setUserSettingHandler),
  dismissAlert: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(dismissAlertSchema)
    .mutation(dismissAlertHandler),
  restoreAlert: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(restoreAlertSchema)
    .mutation(restoreAlertHandler),
  getBookmarkCollections: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getUserBookmarkCollectionsHandler),
  getUserPurchasedRewards: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .query(getUserPurchasedRewardsHandler),
  setLeaderboardEligibility: moderatorProcedure
    .input(setLeaderboardEligbilitySchema)
    .mutation(setLeaderboardEligibilityHandler),
  setEventPointsExclusion: moderatorProcedure
    .input(setLeaderboardEligbilitySchema)
    .mutation(setEventPointsExclusionHandler),
  requestAdToken: verifiedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .mutation(({ ctx }) => {
      assertNotImpersonating(ctx, "Ad tokens can't be requested while impersonating");
      return requestAdToken({ userId: ctx.user.id });
    }),
  updateContentSettings: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(updateContentSettingsSchema)
    .mutation(({ input, ctx }) => updateContentSettings({ userId: ctx.user.id, ...input })),
  getTipaltiStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(isFlagProtected('userPaymentConfiguration'))
    .input(getByIdSchema)
    .query(async ({ input, ctx }) => {
      assertOwnOrModerator(ctx.user, input.id);
      const config = await dbRead.userPaymentConfiguration.findUnique({
        where: { userId: input.id },
        select: { tipaltiAccountId: true },
      });
      return { enabled: !!config?.tipaltiAccountId };
    }),
  enableTipalti: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.Full })
    .use(isFlagProtected('userPaymentConfiguration'))
    .input(getByIdSchema)
    .mutation(async ({ input, ctx }) => {
      // Enabling grants creatorsProgram, which opens Buzz withdrawals, so it is staff-only even for
      // the caller's own account.
      if (!ctx.user.isModerator)
        throw new TRPCError({ code: 'FORBIDDEN', message: ENABLE_TIPALTI_MESSAGE });
      await createTipaltiPayee({ userId: input.id });
      await createNotification({
        userId: input.id,
        type: 'creators-program-enabled',
        category: NotificationCategory.System,
        key: `creators-program-enabled:${input.id}`,
        details: {},
      }).catch();
      await addSystemPermission('creatorsProgram', input.id);
    }),
  resetSubscriptionCaches: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(isFlagProtected('userPaymentConfiguration'))
    .input(getByIdSchema)
    .mutation(async ({ input }) => {
      await invalidateSubscriptionCaches(input.id);
    }),
});
