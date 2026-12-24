import { showcaseOptOutChanged } from '~/shared/constants/version-showcase.constants';
import { assertCollectionItemsVisibleToViewer } from '~/server/services/collection-item-visibility';
import { TRPCError } from '@trpc/server';
import {
  credentialViews,
  isSessionOrFullUserKey,
} from '~/server/services/oauth/enforce-token-scope';
import { orderBy } from 'lodash-es';
import { env } from '~/env/server';
import { clickhouse } from '~/server/clickhouse/client';
import { bustUserCreator } from '~/server/services/user-creator.service';
import { isAllowedAvatarUrl } from '~/server/utils/image-scan-url';
import { pickClientStillImageColumns } from '~/server/utils/image-columns';
import {
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  keysIn,
} from '~/server/services/image-url-ownership';
import { anyImageHeldOrBlocked } from '~/server/services/held-image-keys';
import { constants } from '~/server/common/constants';
import { SUPPORT_LINKS } from '~/components/Support/support.constants';
import {
  OnboardingComplete,
  OnboardingSteps,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import type { Context, ProtectedContext } from '~/server/createContext';
import { getStaticContent, resolveTosHash } from '~/server/services/content.service';
import { MemorializedAccountError } from '~/server/services/memorial.service';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { readModelVersionIdsViaKysely } from '~/server/services/hot-reads-5.reads';
import { onboardingCompletedCounter, onboardingErrorCounter } from '~/server/prom/client';
import { recordUserFeatureToggle } from '~/server/prom/feature-toggle.metrics';
import { getUserFollows } from '~/server/redis/caches';
import { getFollowsViewer } from '~/server/services/follows-viewer.service';
import { redis, REDIS_KEYS, REDIS_SUB_KEYS } from '~/server/redis/client';
import * as rewards from '~/server/rewards';
import { firstDailyFollowReward } from '~/server/rewards/active/firstDailyFollow.reward';
import type { GetAllSchema, GetByIdInput } from '~/server/schema/base.schema';
import type { PaymentMethodDeleteInput } from '~/server/schema/stripe.schema';
import type {
  DeleteUserInput,
  GetAllUsersInput,
  GetEngagedModelsByIdsInput,
  GetBanContentPreviewInput,
  GetByUsernameSchema,
  GetUserByUsernameSchema,
  GetUserCosmeticsSchema,
  GetUserListSchema,
  GetUserTagsSchema,
  ReportProhibitedRequestInput,
  RestoreUserInput,
  SetLeaderboardEligibilitySchema,
  SetUserSettingsInput,
  ToggleBanUser,
  ToggleMuteInput,
  ToggleFavoriteInput,
  ToggleFeatureInput,
  ToggleFollowUserSchema,
  ToggleModelEngagementInput,
  ToggleUserArticleEngagementsInput,
  ToggleUserBountyEngagementsInput,
  UserByReferralCodeSchema,
  UserOnboardingSchema,
  UserUpdateInput,
  GetUserSearchHydrationInput,
  GetCreatorsInput,
} from '~/server/schema/user.schema';
import { usersSearchIndex } from '~/server/search-index';
import { queueOwnedContentUpdate } from '~/server/search-index/user-content-reindex';
import type {
  BadgeCosmetic,
  CardDecorationCosmetic,
  ContentDecorationCosmetic,
  StickerCosmetic,
  NamePlateCosmetic,
  ProfileBackgroundCosmetic,
  SidebarBackgroundCosmetic,
  WithClaimKey,
} from '~/server/selectors/cosmetic.selector';
import { simpleUserSelect } from '~/server/selectors/user.selector';
import { getPendingCollectionReviewCounts } from '~/server/services/collection.service';
import { requestServableLevels } from '~/server/utils/browsing-level';
import { getUserNotificationCount } from '~/server/services/notification.service';
import { countUnclaimedPrizes } from '~/server/services/prize.service';
import { summarizeUnreadCounts } from '~/server/utils/unread-notification-counts';
import { countHeldMysteryBoxes } from '~/server/services/mystery-box-inventory.service';
import { mysteryBoxViewer } from '~/server/utils/mystery-box-viewer';
import { getPendingPlacementCounts } from '~/server/services/placement.service';
import { queueModelMetricPrivacyReindex } from '~/server/services/model.service';
import { getUserResourceReview } from '~/server/services/resourceReview.service';
import {
  createCustomer,
  deleteCustomerPaymentMethod,
  getCustomerPaymentMethods,
} from '~/server/services/stripe.service';
import {
  BlockedByUsers,
  BlockedUsers,
  HiddenUsers,
} from '~/server/services/user-preferences.service';
import {
  claimCosmetic,
  createUserReferral,
  deleteUser,
  deleteBasicDataForUser,
  deleteUserProfilePictureCache,
  equipCosmetic,
  getCreators,
  getCreatorsByCursor,
  getUserBookmarkCollections,
  getBanContentPreview,
  getUserById,
  getProfilePicturesForUsers,
  getUserByUsername,
  getUserCosmetics,
  getUserCreator,
  getUserDownloadedModelVersions,
  getUserEngagedModelsByIds,
  getUserEngagedModelVersions,
  getUserList,
  getUserPurchasedRewards,
  getUsers,
  getUserContentSettings,
  getUserSettings,
  setAlertDismissed,
  getUsersWithSearch,
  isUsernamePermitted,
  restoreUser,
  setLeaderboardEligibility,
  setEventPointsExclusion,
  setUserMuted,
  setUserSetting,
  setEmailVerificationRequired,
  patchUserSettings,
  splitSettingsPatch,
  toggleBan,
  toggleBookmarked,
  toggleFollowUser,
  toggleModelEngagement,
  toggleModelNotify,
  toggleReview,
  toggleUserArticleEngagement,
  toggleUserBountyEngagement,
  unequipCosmeticByType,
  updateLeaderboardRank,
  updateLeaderboardRankForUsers,
  updateUserById,
  userByReferralCode,
} from '~/server/services/user.service';
import { hasModeratorGrant } from '~/server/services/moderator-grants';
import { isParticipationBanned } from '~/server/services/participation-ban';
import { setParticipationBan } from '~/server/services/participation-ban.service';
import { getWithheldCosmeticIds } from '~/server/services/creator-shop-withheld';
import { assertEmailAllowed } from '~/server/services/blocklist.service';
import { issueEmailVerification } from '~/server/services/email-verification.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
  withRetries,
} from '~/server/utils/errorHandling';
import { boundExcludedUserIds } from '~/server/utils/excluded-user-ids';
import {
  assertPaginationDepth,
  capPagingDepth,
  DEFAULT_PAGE_SIZE,
  getPagination,
  getPagingData,
} from '~/server/utils/pagination-helpers';
import { refreshSession } from '~/server/auth/session-invalidation';
import { couldAwaitTosReacceptance } from '~/server/common/tos-reacceptance';
import { releaseStrikeMuteOnTosAcceptance } from '~/server/services/strike.service';
import { trackModActivity } from '~/server/services/moderator.service';
import { logToAxiom } from '~/server/logging/client';
import { Flags } from '~/shared/utils/flags';
import { isSystemAccountMeta } from '@civitai/auth';
import type { ModelVersionEngagementType } from '~/shared/utils/prisma/enums';
import { CosmeticType, ModelEngagementType, UserEngagementType } from '~/shared/utils/prisma/enums';
import { isUUID, removeTags } from '~/utils/string-helpers';
import { isDefined } from '~/utils/type-guards';
import { getUserBuzzBonusAmount } from '../common/user-helpers';
import { verifyCaptchaToken } from '../recaptcha/client';
import { createBuzzTransaction } from '../services/buzz.service';
import type { FeatureAccess } from '../services/feature-flags.service';
import {
  computeUserFeatureFlagsOverlay,
  defaultToggleableFeatures,
  getFliptGatedEligibility,
} from '../services/feature-flags.service';
import {
  getEntityCoverImage,
  ingestImageById,
  queueReplacedImageDeletion,
} from '../services/image.service';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { queueScamScan } from '~/server/services/text-scan/scam-scan-queue';
import { stripBlockProvenanceMetadata } from '~/shared/utils/block-provenance-metadata';
import { avatarAtLevel, withPublicAvatar } from '~/server/utils/public-avatar';
import { publicBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';

export const getAllUsersHandler = async ({
  input,
  ctx,
}: {
  input: GetAllUsersInput;
  ctx: Context;
}) => {
  try {
    const [blockedUsers, blockedByUsers] = await Promise.all([
      BlockedUsers.getCached({ userId: ctx.user?.id }),
      BlockedByUsers.getCached({ userId: ctx.user?.id }),
    ]);

    // Dedupe + cap the merged exclusion list before it feeds getUsers' raw `NOT IN`
    // (Prisma) / getUsersWithSearch — a heavily-blocked viewer otherwise overflows the
    // Postgres bind-param limit → P2029 → 500 (same class as comment.getAll). Ordering is a
    // load-bearing safety priority: pre-existing excluded ids (hidden-user prefs) first,
    // then the INVOLUNTARY blocked-by list, then the viewer's own block list (sacrificed
    // first on overflow). See boundExcludedUserIds.
    input.excludedUserIds = boundExcludedUserIds(
      input.excludedUserIds ?? [],
      blockedByUsers.map((u) => u.id),
      blockedUsers.map((u) => u.id)
    );

    const searchMethod =
      ctx.user?.isModerator && input.contestBanned ? getUsers : getUsersWithSearch;

    const users = await searchMethod({
      ...input,
      email: ctx.user?.isModerator ? input.email : undefined,
    });

    return users;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserCreatorHandler = async ({
  input: { username, id, leaderboardId },
  ctx,
}: {
  input: GetUserByUsernameSchema;
  ctx: Context;
}) => {
  username = username?.toLowerCase();
  if (!username && !id) throw throwBadRequestError('Must provide username or id');
  if (id === constants.system.user.id || username === constants.system.user.username) return null;

  try {
    const user = await getUserCreator({
      username,
      id,
      leaderboardId,
      isModerator: ctx.user?.isModerator,
    });
    if (!user) throw throwNotFoundError('Could not find user');
    if (!ctx.user?.isModerator) {
      // Mask from non-moderators
      user.excludeFromLeaderboards = false;
      user.excludeFromEventPoints = false;
    }

    return user;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getUsernameAvailableHandler = async ({
  input,
  ctx,
}: {
  input: GetByUsernameSchema;
  ctx: ProtectedContext;
}) => {
  try {
    if (!(await isUsernamePermitted(input.username))) return false;
    const user = await getUserByUsername({ ...input, select: { id: true } });
    return !user || user.id === ctx.user.id;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getUserByIdHandler = async ({ input }: { input: GetByIdInput }) => {
  try {
    const user = await getUserById({ ...input, select: simpleUserSelect });
    if (!user) throw throwNotFoundError(`No user with id ${input.id}`);

    return user;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

/**
 * The authoritative avatar for a set of users, for search results to render.
 *
 * The search indexes carry a COPY of this, baked in when the document was last built, and
 * nothing rebuilds an existing document when the user changes their avatar — so the copy
 * is stale for as long as the document is not otherwise touched, and becomes a broken
 * image once `remove-replaced-images` reaps the original. Measured on production: 100 of
 * 120 sampled `collections_v3` documents, and 69 of 120 `models_v9`.
 *
 * Reads through `profilePictureCache`, so this is a Redis hit rather than a query.
 *
 * Public because search is public, and this returns nothing a search hit does not already
 * expose. The id list is capped in the schema.
 */
export const getUserSearchHydrationHandler = async ({
  input,
}: {
  input: GetUserSearchHydrationInput;
}) => {
  try {
    return { profilePictures: await getProfilePicturesForUsers([...new Set(input.ids)]) };
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getNotificationSettingsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  const { id } = ctx.user;

  try {
    const notificationsSettings = await dbRead.userNotificationSettings.findMany({
      where: { userId: id },
      select: { id: true, type: true, disabledAt: true },
    });

    return notificationsSettings;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const checkUserNotificationsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  const { id } = ctx.user;

  try {
    const unopenedBoxes = countHeldMysteryBoxes(mysteryBoxViewer(ctx)).catch(() => 0);
    const unclaimedPrizes = ctx.features.userMenuV2
      ? countUnclaimedPrizes(id).catch(() => 0)
      : Promise.resolve(0);
    // Concurrent, not serial: these hit two different backends — the
    // notifications service over HTTP (1.5 s per attempt, one retry) and the main
    // Postgres replica — with no data dependency between them. Awaiting them in
    // sequence tacked a full DB round trip onto a request already waiting on a
    // retrying HTTP call.
    const [unreadCount, placementCounts, collectionReviewCounts] = await Promise.all([
      getUserNotificationCount({ userId: id, unread: true }),
      // Degrades to zeroes rather than failing the request, matching
      // getUserNotificationCount: an under-reported badge for one session beats
      // taking the notification bell down with it.
      getPendingPlacementCounts({ ownerId: id }).catch(() => ({ sticker: 0, remix: 0 })),
      getPendingCollectionReviewCounts({
        userId: id,
        levels: requestServableLevels(ctx),
        views: credentialViews(ctx),
      }).catch(() => ({
        total: 0,
        byCollection: {},
      })),
    ]);

    // `pendingPlacements` rides along here rather than getting its own query:
    // this is the one request that already runs once per session for every
    // signed-in user (`staleTime: Infinity`, see useQueryNotificationsCount),
    // and the user menu badge needs a number on every page. A second per-page
    // count would be a production cost for a creator-only chore.
    //
    // Deliberately NOT folded into `all`: that number is the notification bell's
    // badge, and a pending placement is not an unread notification. Adding it
    // there would inflate the bell by rows the drawer cannot show and cannot
    // clear. It is also excluded by name from the client's mark-all-read wipe —
    // see NON_CATEGORY_COUNT_KEYS in notifications.utils.ts, which is where the
    // invariant for adding another non-category key to this payload lives.
    return {
      ...summarizeUnreadCounts(unreadCount),
      // One number for the menu entry, and the split for the segmented control
      // on the placements page — the entry points at both queues now, so a
      // sticker-only count would under-report the thing it links to.
      pendingPlacements: placementCounts.sticker + placementCounts.remix,
      pendingStickerPlacements: placementCounts.sticker,
      pendingRemixSubmissions: placementCounts.remix,
      // The sum only. The per-collection breakdown rides `collection.getAllUser`
      // instead: `applyMarkReadToCounts` is typed over a Record<string, number>,
      // so an object here breaks that generic — and if it ever fell out of
      // NON_CATEGORY_COUNT_KEYS the blanket branch would assign 0 OVER the map
      // rather than merely zero a count.
      pendingCollectionReviews: collectionReviewCounts.total,
      unopenedBoxes: await unopenedBoxes,
      unclaimedPrizes: await unclaimedPrizes,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// 🔴 Shares the PREDICATE with the image-scan ingestion allowlist
// (`isAllowedAvatarUrl` in ~/server/utils/image-scan-url), not just the host list. Sharing
// only the list left each side open-coding the test that applies it, and they diverged:
// the ingestion side checks the normalized href while this one checked the raw string, so
// `…/avatars/../attachments/x` was refused there and accepted here.
const verifyAvatar = (avatar: string) => {
  if (avatar.startsWith('http')) return isAllowedAvatarUrl(avatar);
  else if (isUUID(avatar)) return true; // Is a CF Images UUID
  return false;
};

/**
 * Cheap "whoami" for the authenticated caller, sourced entirely from the
 * session/JWT (ctx.user) — no DB round-trip. Works with API-key auth. Returns
 * the fields a headless/agent (MCP) caller needs to reason about its own
 * account: identity, onboarding state (raw bitflag + decoded steps + an
 * isOnboarded boolean), moderation/account flags, and tier/membership when
 * cheaply available on the session.
 *
 * Note: does NOT use simpleUserSelect (which omits muted / isModerator /
 * onboarding) — these come straight off the SessionUser.
 */
export const getSelfStatusHandler = ({ ctx }: { ctx: ProtectedContext }) => {
  const { user } = ctx;

  const onboardingSteps = Flags.instanceToArray(user.onboarding)
    .map((flag) => OnboardingSteps[flag] as keyof typeof OnboardingSteps | undefined)
    .filter((name): name is keyof typeof OnboardingSteps => !!name);

  return {
    id: user.id,
    username: user.username ?? null,
    onboarding: {
      raw: user.onboarding,
      completedSteps: onboardingSteps,
      isOnboarded: Flags.hasFlag(user.onboarding, OnboardingComplete),
    },
    muted: !!user.muted,
    isModerator: !!user.isModerator,
    bannedAt: user.bannedAt ?? null,
    deletedAt: user.deletedAt ?? null,
    tier: user.tier ?? null,
    subscriptionId: user.subscriptionId ?? null,
  };
};

export const completeOnboardingHandler = async ({
  input,
  ctx,
}: {
  input: UserOnboardingSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { domain } = ctx;
    const { id } = ctx.user;
    const onboarding = Flags.addFlag(ctx.user.onboarding, input.step);
    const changed = onboarding !== ctx.user.onboarding;

    switch (input.step) {
      case OnboardingSteps.TOS: {
        const now = new Date();
        // Store the accepted content hash alongside the date so a freshly-onboarded
        // user is hash-backed immediately and immune to stray `lastmod` bumps.
        const tos = await getStaticContent({ slug: ['tos'], ctx: { domain } as Context });
        const tosHash = resolveTosHash(tos.hash);
        await dbWrite.user.update({ where: { id }, data: { onboarding } });
        await setUserSetting(
          id,
          domain === 'green'
            ? { tosGreenLastSeenDate: now, tosGreenAcceptedHash: tosHash }
            : { tosLastSeenDate: now, tosAcceptedHash: tosHash }
        );
        break;
      }
      case OnboardingSteps.RedTOS: {
        const tos = await getStaticContent({ slug: ['tos'], ctx: { domain } as Context });
        await dbWrite.user.update({ where: { id }, data: { onboarding } });
        await setUserSetting(id, {
          tosRedLastSeenDate: new Date(),
          tosRedAcceptedHash: resolveTosHash(tos.hash),
        });
        break;
      }
      case OnboardingSteps.Profile: {
        if (input.username && !(await isUsernamePermitted(input.username)))
          throw throwBadRequestError('Invalid username');

        // Off the row, not off `ctx.user`: the session shape is cached for up to 4h, so comparing
        // against it lets a stale email skip `assertEmailAllowed` and skip the stamp below. From the
        // PRIMARY, because the comparison decides a write — a replica read would decide on a row that
        // may already have moved.
        const current = await dbWrite.user.findUnique({
          where: { id },
          select: { email: true, emailVerified: true, username: true },
        });
        // OAuth providers that hand us no email (Reddit) land here with `email: null`, and this step
        // then REQUIRES one — free text that is never verified, which is the burner ring's door in.
        // Compared case-insensitively because the column is `citext`: a case-only retype is the SAME
        // address, and treating it as a change would revoke a verification the user already earned.
        const emailChanged =
          !!input.email && input.email.toLowerCase() !== current?.email?.toLowerCase();
        // This step only sets a first address. Replacing one goes through `requestEmailChange`, which
        // proves the new address before writing it.
        if (!input.email && !current?.email) throw throwBadRequestError('Please provide an email');
        if (emailChanged && current?.email)
          throw throwBadRequestError(
            'Your account already has an email address. Use Change email in your account settings to change it.'
          );
        if (emailChanged && input.email) await assertEmailAllowed(input.email);

        // `emailVerified` attests to ONE address. Carrying it across a change would leave the flag
        // vouching for an address nobody proved, and would hand the gate a free bypass: sign in with a
        // verified provider, then type someone else's address here.
        const verified = emailChanged ? null : current?.emailVerified ?? null;

        // 🔴 BEFORE the row write, and the order is the whole point. These are three statements with
        // no transaction between them. Stamped second, a failure here after the row had committed
        // would leave the user retrying a step whose `changed` and `emailChanged` are now both false —
        // so the retry writes no stamp and the account finishes ungated, permanently, with nothing
        // left to re-stamp it. Stamped first, the same failure commits nothing and the retry is clean.
        //
        // Only when this step is genuinely ESTABLISHING the address — the first time it completes, or
        // when it sets a first address. A bare re-submit must not stamp: `onboarding` is caller-supplied
        // input, so without that condition any account could mark itself, including one that predates
        // the rule and has been posting for years.
        if (changed || emailChanged) await setEmailVerificationRequired(id, !verified);

        await dbWrite.user.update({
          where: { id },
          data: {
            onboarding,
            username: input.username,
            ...(emailChanged ? { email: input.email, emailVerified: null } : {}),
          },
        });
        if (input.username && input.username !== current?.username) {
          queueScamScan({ entityType: 'User', entityId: id });
          // The user index already holds this account from signup, and its incremental sync scans
          // on `createdAt`, so without the enqueue search keeps the pre-onboarding username.
          // Best-effort: the row is committed, and a cache/Redis blip must not fail the step.
          await Promise.all([
            deleteBasicDataForUser(id).catch(handleLogError),
            usersSearchIndex
              .queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }])
              .catch(handleLogError),
            bustUserCreator(id, { usernames: current?.username ? [current.username] : [] }),
          ]);
          void queueOwnedContentUpdate(id);
        }

        // 🔴 `changed` only — NOT `emailChanged`. The caller picks the recipient, so sending on
        // every address change made this an unmetered way to mail an arbitrary third party from
        // Civitai's sending domain: alternate two addresses and loop. `changed` can be true at most
        // once per account, so this path sends at most once. A user who mistypes their address
        // corrects it through Change email, which mails the corrected address.
        //
        // The address is passed rather than re-read: a replica read right after this write can still
        // hold the OLD row, and a token minted for the old address silently reverts the change when
        // its link is clicked — `confirmEmailChange` writes the address the TOKEN carries, not the one
        // the mail reached. Best-effort: the step is committed above, and a mail failure must not
        // report a step the user then re-submits.
        const address = input.email ?? current?.email;
        if (changed && !verified && address)
          await issueEmailVerification(
            id,
            address,
            input.username ?? current?.username ?? null
          ).catch(handleLogError);
        break;
      }
      case OnboardingSteps.BrowsingLevels: {
        await dbWrite.user.update({
          where: { id },
          data: { onboarding },
        });
        break;
      }
      case OnboardingSteps.Buzz: {
        const { recaptchaToken, captchaDebug } = input;
        if (!recaptchaToken) throw throwAuthorizationError('recaptchaToken required');

        const validCaptcha = await verifyCaptchaToken({
          token: recaptchaToken,
          secret: env.CF_MANAGED_TURNSTILE_SECRET,
          ip: ctx.ip,
          meta: { source: 'onboarding-buzz', userId: id, ...(captchaDebug ?? {}) },
        });
        if (!validCaptcha) throw throwAuthorizationError('Recaptcha Failed. Please try again.');

        // No "already onboarded" gate: a resubmit is how a failed payment is retried, and the
        // externalTransactionId below keeps that from paying twice.
        const current = await dbWrite.user.findUnique({ where: { id }, select: { meta: true } });
        const bonusOwed = !isSystemAccountMeta(current?.meta);

        await dbWrite.user.update({ where: { id }, data: { onboarding } });
        if (input.userReferralCode || input.source) {
          await createUserReferral({
            id,
            userReferralCode: input.userReferralCode,
            source: input.source,
            ip: ctx.ip,
          });
        }

        if (bonusOwed)
          await withRetries(() =>
            createBuzzTransaction({
              fromAccountId: 0,
              toAccountId: ctx.user.id,
              amount: getUserBuzzBonusAmount(),
              description: 'Onboarding bonus',
              type: TransactionType.Reward,
              externalTransactionId: `${ctx.user.id}-onboarding-bonus`,
              toAccountType: 'blue',
            })
          ).catch(handleLogError);
        break;
      }
    }

    // The session user carries `onboarding` (and username/email) from the SHARED session cache: post-cutover the
    // main app READS the cached SessionUser, it no longer recomputes it per request. Bust that cache so the
    // client's next session read reflects the advanced step — without this the stale cached `onboarding` makes a
    // NEW user repeat the same step forever ("can't get through account creation"). Mirrors updateUserHandler.
    //
    // 🔴 Gating on `changed` ALONE is narrower than what this handler WRITES. The Profile step writes
    // `username` unconditionally and a first `email` (see the switch above), and both are carried on the session shape — so a
    // re-submit of a step whose bit is already set advanced nothing, skipped the bust, and left the new username
    // in the database with the old one in the session for the rest of its 4h TTL. Bust on either condition.
    const wroteSessionIdentity =
      input.step === OnboardingSteps.Profile && (!!input.username || !!input.email);
    // Best-effort, like the sibling call in `user.service.ts:updateUserContentSettings`. The onboarding
    // step above is already COMMITTED by the time we get here, so letting an invalidation failure reach
    // the `catch` below would `throwDbError` a mutation that succeeded — the client is told the step
    // failed and re-submits an already-applied write. A failed bust degrades to staleness bounded by the
    // entry's own 4h TTL, which is strictly better than that. Logged, never swallowed silently.
    if (changed || wroteSessionIdentity)
      await refreshSession(id, { caller: 'profile' }).catch(handleLogError);

    const isComplete = onboarding === OnboardingComplete;
    if (isComplete && changed && onboardingCompletedCounter) onboardingCompletedCounter.inc();
  } catch (e) {
    const err = e as Error;
    // A TRPCError here is a policy REFUSAL (blocked domain, undeliverable domain, rejected
    // username), not a fault. Counting those inflates the error signal and hides the refusal rate.
    if (!(e instanceof TRPCError) && !err.message.includes('constraint failed'))
      onboardingErrorCounter?.inc();
    if (e instanceof TRPCError) throw e;
    throw throwDbError(e);
  }
};

export const updateUserHandler = async ({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: Partial<UserUpdateInput>;
}) => {
  const {
    id,
    badgeId,
    nameplateId,
    profileDecorationId,
    profileBackgroundId,
    cardDecorationId,
    sidebarBackgroundId,
    username,
    source,
    landingPage,
    userReferralCode,
    profilePicture: inputProfilePicture,
    ...data
  } = input;
  const currentUser = ctx.user;
  if (id !== currentUser.id) throw throwAuthorizationError();
  // An address is only ever set from a signed-in session, as in `completeOnboardingStep`.
  if (ctx.apiKeyId != null) delete data.email;
  if (username && !(await isUsernamePermitted(username)))
    throw throwBadRequestError('Invalid username');

  if (data.image) {
    const valid = verifyAvatar(data.image);
    if (!valid) throw throwBadRequestError('Invalid avatar URL');
  }

  // Drop invalid avatar references (e.g. a client-only `blob:` URL from a stale
  // upload bundle) instead of persisting them. We don't throw here so the rest of
  // the profile still saves — the avatar simply isn't updated with the bad value.
  const profilePicture =
    inputProfilePicture?.url && !verifyAvatar(inputProfilePicture.url)
      ? undefined
      : inputProfilePicture;

  try {
    // From the primary: the unchanged-value pass below must not compare against a lagging replica.
    const user = await getUserById({
      id,
      db: dbWrite,
      select: {
        username: true,
        image: true,
        profilePictureId: true,
        profilePicture: { select: { userId: true } },
      },
    });
    if (!user) throw throwNotFoundError(`No user with id ${id}`);

    // The client sends the current picture's id when it re-saves it, and no id for a new upload.
    // The edit form fills a missing picture with `{ url: user.image }`; re-sent unchanged, that is
    // no new upload. A picture withheld from its owner's read must not be replaced by it.
    const isImageFallback =
      !!profilePicture && !profilePicture.id && !!user.image && profilePicture.url === user.image;
    const newPicture =
      profilePicture && profilePicture.id !== user.profilePictureId && !isImageFallback
        ? { ...profilePicture, id: undefined }
        : undefined;
    const newPictureUrls = [newPicture?.url, data.image !== user.image ? data.image : null];
    await assertClientImageUrlsUsable({
      urls: newPictureUrls,
      userId: id,
      site: 'user-profile-picture',
    });
    await assertClientKeysIssuedToCaller({
      urls: newPictureUrls,
      userId: id,
      site: 'user-profile-picture',
    });
    if (
      await anyImageHeldOrBlocked(
        dbWrite,
        newPictureUrls.flatMap((url) => keysIn(url))
      )
    )
      throw throwBadRequestError('Invalid avatar URL');
    // Our upload keys reach `User.image` only through `profilePicture`, whose Image row is scanned.
    if (data.image && data.image !== user.image && keysIn(data.image).length)
      throw throwBadRequestError('Invalid avatar URL');

    const payloadCosmeticIds: number[] = [];
    const unequipPromises: Promise<unknown>[] = [];
    if (badgeId) payloadCosmeticIds.push(badgeId);
    else if (badgeId === null)
      unequipPromises.push(unequipCosmeticByType({ userId: id, type: CosmeticType.Badge }));

    if (nameplateId) payloadCosmeticIds.push(nameplateId);
    else if (nameplateId === null)
      unequipPromises.push(unequipCosmeticByType({ userId: id, type: CosmeticType.NamePlate }));

    if (profileDecorationId) payloadCosmeticIds.push(profileDecorationId);
    else if (profileDecorationId === null)
      unequipPromises.push(
        unequipCosmeticByType({ userId: id, type: CosmeticType.ProfileDecoration })
      );

    if (profileBackgroundId) payloadCosmeticIds.push(profileBackgroundId);
    else if (profileBackgroundId === null)
      unequipPromises.push(
        unequipCosmeticByType({ userId: id, type: CosmeticType.ProfileBackground })
      );

    if (cardDecorationId) payloadCosmeticIds.push(cardDecorationId);
    else if (cardDecorationId === null)
      unequipPromises.push(
        unequipCosmeticByType({ userId: id, type: CosmeticType.CardDecoration })
      );

    // Only the redesigned profile draws a sidebar background, so only its customizer sets one.
    const sidebarId = ctx.features?.profileRedesign ? sidebarBackgroundId : undefined;
    if (sidebarId) payloadCosmeticIds.push(sidebarId);
    else if (sidebarId === null)
      unequipPromises.push(
        unequipCosmeticByType({ userId: id, type: CosmeticType.SidebarBackground })
      );

    await Promise.all(unequipPromises);

    const isSettingCosmetics = payloadCosmeticIds.length > 0;

    // An unchanged image stays out of the write, so a moderation clear committed since the read stands.
    // A new picture replaces an upload key left in `User.image`: only the profile picture may carry one.
    const imageChanged = data.image !== undefined && data.image !== user.image;
    const image = imageChanged
      ? data.image
      : newPicture && keysIn(user.image).length
      ? null
      : undefined;

    const updatedUser = await updateUserById({
      id,
      data: {
        ...data,
        image,
        username,
        profilePicture: newPicture
          ? {
              create: {
                ...pickClientStillImageColumns(newPicture),
                metadata: {
                  ...stripBlockProvenanceMetadata(newPicture.metadata),
                  profilePicture: true,
                  userId: id,
                  username,
                },
                userId: id,
              },
            }
          : undefined,
      },
      updateSource: 'updateUser',
    });

    // Post-update operations â€” parallelize independent work
    const postUpdatePromises: Promise<unknown>[] = [];

    // Queue the old profilePic for a DEFERRED reap, and ingest the new one.
    //
    // This used to be an inline image delete, which destroyed the row and the stored
    // object the instant the new picture saved. The write is instant; the references are
    // not — the image CDN caches its redirect for 24h, the account-switcher roster in
    // localStorage is durable by design, and other surfaces hold rendered avatar urls. None
    // of those are bugs on their own; they only became user-visible breakage because the
    // target was *gone* rather than merely *stale*. Queuing instead keeps the old picture
    // fetchable for the retention window, so every one of those caches self-corrects.
    //
    // Only a picture this user owns is ever queued.
    if (newPicture && user.profilePictureId && user.profilePicture?.userId === id) {
      postUpdatePromises.push(queueReplacedImageDeletion([user.profilePictureId]));
    }

    if (newPicture && updatedUser.profilePictureId) {
      postUpdatePromises.push(
        ingestImageById({ id: updatedUser.profilePictureId }).then(() =>
          deleteUserProfilePictureCache(id)
        )
      );
    }

    if (isSettingCosmetics)
      postUpdatePromises.push(equipCosmetic({ userId: id, cosmeticId: payloadCosmeticIds }));

    // Without this the new showcase isn't visible until the nightly rebuild, up to 24h later.
    // The modal sends the field on every user-level save, so this recomputes on cosmetic
    // saves too. That is deliberate: the upsert is cheap and idempotent, cheaper than
    // reading the stored value back to compare.
    if (input.leaderboardShowcase !== undefined)
      postUpdatePromises.push(updateLeaderboardRankForUsers({ userIds: id }));

    if (userReferralCode || source || landingPage) {
      postUpdatePromises.push(
        createUserReferral({
          id: updatedUser.id,
          userReferralCode,
          source,
          landingPage,
          ip: ctx.ip,
        })
      );
    }

    postUpdatePromises.push(
      usersSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }])
    );

    // The name before this save, so a rename also purges responses cached under the old name.
    await bustUserCreator(id, { usernames: user.username ? [user.username] : [] });

    // The `.catch` is attached BEFORE the push, not around the `Promise.all` below: this batch runs after
    // the user row is already written, and `Promise.all` rejects on the FIRST rejection, so an unguarded
    // cache bust here both `throwDbError`s a committed write and masks whatever the other members did.
    // Guarding this one member keeps the rest of the batch reporting its own failures normally.
    postUpdatePromises.push(refreshSession(id, { caller: 'profile' }).catch(handleLogError));

    await Promise.all(postUpdatePromises);

    return updatedUser;
  } catch (error) {
    if (error instanceof TRPCError) throw error; // Rethrow the error if it's already a TRCPError
    else throw throwDbError(error); // Otherwise, generate a db error
  }
};

export const SELF_DELETE_RESTRICTED_MESSAGE = `Restricted accounts can't be closed from account settings. You can still have your account deleted: open a ticket through our support portal at ${SUPPORT_LINKS.portal} and our team will process it.`;

export const deleteUserHandler = async ({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: DeleteUserInput;
}) => {
  const { id } = input;
  const currentUser = ctx.user;
  // Self-only, in every environment. A moderator deleting somebody else's account goes through
  // `/api/mod/user/delete`, which writes a ModActivity row.
  if (id !== currentUser.id) throw throwAuthorizationError();

  // A muted account can't close itself: deletion nulls the email and OAuth links, so the person
  // could sign up again without the mute. Read from the primary, not the session, so a mute that
  // landed after the session was issued still counts. Banned accounts never get here (`isAuthed`).
  // Erasure stays available through support, which deletes via `/api/mod/user/delete`.
  const self = await dbWrite.user.findUnique({ where: { id }, select: { muted: true } });
  if (self?.muted)
    throw new TRPCError({ code: 'FORBIDDEN', message: SELF_DELETE_RESTRICTED_MESSAGE });

  try {
    const user = await deleteUser({ ...input, actorId: currentUser.id });
    if (!user) throw throwNotFoundError(`No user with id ${id}`);

    await ctx.track.userActivity({
      targetUserId: id,
      type: 'Account closure',
    });

    return user;
  } catch (error) {
    // The same refusal as a restricted account, so the two cannot be told apart.
    if (error instanceof MemorializedAccountError)
      throw new TRPCError({ code: 'FORBIDDEN', message: SELF_DELETE_RESTRICTED_MESSAGE });
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const restoreUserHandler = async ({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: RestoreUserInput;
}) => {
  const { id } = input;
  try {
    const result = await restoreUser(input);

    await ctx.track.userActivity({
      targetUserId: id,
      type: 'Account restoration',
    });

    return result;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// Per-visible-set membership handler. Replaced the removed unbounded
// `getUserEngagedModelsHandler`, whose whole-history response was a serialize-freeze
// source. Bounded input → bounded response, so there is no cache: the tiny,
// index-scannable payload isn't worth the combinatorial keyspace + bust-site sprawl.
export const getUserEngagedModelsByIdsHandler = async ({
  input,
  ctx,
}: {
  input: GetEngagedModelsByIdsInput;
  ctx: ProtectedContext;
}) => {
  const { id } = ctx.user;
  try {
    return await getUserEngagedModelsByIds({ id, modelIds: input.modelIds });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

type EngagedModelVersionType = ModelVersionEngagementType | 'Downloaded';

export const getUserEngagedModelVersionsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  const userId = ctx.user.id;
  const versions = await readModelVersionIdsViaKysely((await loadKyselyDb()).kyselyRead, input.id);
  const modelVersionIds = versions.map((x) => x.id);

  try {
    const engagements = await getUserEngagedModelVersions({ userId, modelVersionIds });
    const downloads = await getUserDownloadedModelVersions({ userId, modelVersionIds });

    // turn array of user.engagedModelVersions into object with `type` as key and array of modelVersionId as value
    const engagedModelVersions = engagements.reduce<Record<EngagedModelVersionType, number[]>>(
      (acc, engagement) => {
        const { type, modelVersionId } = engagement;
        if (!acc[type]) acc[type] = [];
        acc[type].push(modelVersionId);
        return acc;
      },
      {} as Record<EngagedModelVersionType, number[]>
    );
    engagedModelVersions.Downloaded = downloads.map((x) => x.modelVersionId);

    return engagedModelVersions;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getCreatorsHandler = async ({ input }: { input: GetCreatorsInput }) => {
  const { limit = DEFAULT_PAGE_SIZE, page, query, cursor } = input;

  if (cursor !== undefined) {
    try {
      const { items, nextCursor } = await getCreatorsByCursor({ cursor, limit, query });
      return {
        items: items.map((item) => withPublicAvatar(item, publicBrowsingLevelsFlag)),
        nextCursor,
      };
    } catch (error) {
      throw throwDbError(error);
    }
  }

  const { take, skip } = getPagination(limit, page);
  assertPaginationDepth({ take, skip, page });

  try {
    const results = await getCreators({
      query,
      take,
      skip,
      count: true,
      excludeIds: [-1], // Exclude civitai user
      select: {
        username: true,
        // Count published models in the DB instead of fetching every published
        // model id per creator just to take `.length`. The only consumer
        // (src/pages/api/v1/creators.ts) reads modelCount, not the model rows.
        _count: { select: { models: { where: { status: 'Published' } } } },
        profilePicture: { select: { url: true, nsfwLevel: true, type: true } },
      },
    });
    const items = results.items.map((item) => ({
      ...item,
      profilePicture: avatarAtLevel(item.profilePicture, publicBrowsingLevelsFlag),
    }));

    return capPagingDepth(getPagingData({ ...results, items }, take, page), take);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserFollowingListHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    return await getUserFollows(ctx.user.id);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getFollowsMeHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    return await getFollowsViewer({ viewerId: ctx.user.id, userId: input.id });
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserListsHandler = async ({ input }: { input: GetByUsernameSchema }) => {
  try {
    const { username } = input;

    const user = await getUserByUsername({ username, select: { id: true } });
    if (!user) throw throwNotFoundError(`No user with username ${username}`);

    const filteredUsers = [-1, user.id]; // Exclude civitai user and the user themselves

    const [followingCount, followersCount] = await dbRead.$transaction([
      dbRead.userEngagement.count({
        where: {
          userId: user.id,
          type: UserEngagementType.Follow,
          targetUserId: { notIn: filteredUsers },
        },
      }),
      dbRead.userEngagement.count({
        where: {
          targetUserId: user.id,
          type: UserEngagementType.Follow,
          userId: { notIn: filteredUsers },
        },
      }),
    ]);

    // Get blocked users separately since it uses cache
    const [hiddenUsers, blockedUsers] = await Promise.all([
      HiddenUsers.getCached({ userId: user.id }),
      BlockedUsers.getCached({ userId: user.id }),
    ]);

    return {
      followingCount,
      followersCount,
      hiddenCount: hiddenUsers.length,
      blockedCount: blockedUsers.length,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getUserListHandler = async ({ input }: { input: GetUserListSchema }) => {
  try {
    return await getUserList(input);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const toggleFollowUserHandler = async ({
  input,
  ctx,
}: {
  input: ToggleFollowUserSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { ip, user } = ctx;
    const { id: userId } = user;
    const following = await toggleFollowUser({ ...input, userId });
    if (following) {
      await firstDailyFollowReward.apply({ followingId: input.targetUserId, userId }, { ip });
      ctx.track
        .userEngagement({
          type: 'Follow',
          targetUserId: input.targetUserId,
        })
        .catch(handleLogError);
    } else {
      ctx.track
        .userEngagement({
          type: 'Delete',
          targetUserId: input.targetUserId,
        })
        .catch(handleLogError);
    }

    return { following };
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserHiddenListHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    const { id: userId } = ctx.user;
    //TODO CLEAN UP: Can this just be an array of ids?
    const user = await getUserById({
      id: userId,
      select: {
        engagingUsers: {
          where: { type: 'Hide' },
          select: { targetUser: { select: simpleUserSelect } },
        },
      },
    });

    if (!user) throw throwNotFoundError(`No user with id ${userId}`);

    return user.engagingUsers.map(({ targetUser }) => targetUser);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export async function toggleFavoriteHandler({
  input: { modelId, modelVersionId, setTo },
  ctx,
}: {
  input: ToggleFavoriteInput;
  ctx: ProtectedContext;
}) {
  const { id: userId, muted } = ctx.user;
  if (muted) return false;

  // Before the review and notify writes, so a refused favorite leaves nothing half-saved.
  if (setTo)
    await assertCollectionItemsVisibleToViewer({
      itemKey: 'modelId',
      ids: [modelId],
      userId,
      isModerator: ctx.user.isModerator,
      ownerView: false,
    });

  // Toggle review (on/off)
  const reviewResult = await toggleReview({
    modelId,
    modelVersionId,
    userId,
    setTo,
  });

  // If favoriting, also bookmark and notify
  if (setTo) {
    // Toggle notifications
    await toggleModelEngagement({
      modelId,
      type: ModelEngagementType.Notify,
      userId,
      setTo,
    });

    // Toggle to bookmark collection
    await toggleBookmarked({
      type: 'Model',
      entityId: modelId,
      userId,
      isModerator: ctx.user.isModerator,
      setTo,
    });
  } else {
    // Need dbWrite to avoid propagation lag
    const userModelReviews = await getUserResourceReview({ userId, modelId, tx: dbWrite });

    // Remove it from bookmark collection if no reviews
    if (!userModelReviews?.length)
      // Toggle to bookmark collection
      await toggleBookmarked({
        type: 'Model',
        entityId: modelId,
        userId,
        setTo,
      });
  }

  await redis.del(`${REDIS_KEYS.USER.BASE}:${userId}:${REDIS_SUB_KEYS.USER.MODEL_ENGAGEMENTS}`);

  return reviewResult;
}

export const toggleNotifyModelHandler = async ({
  input,
  ctx,
}: {
  input: ToggleModelEngagementInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const result = input.type
      ? await toggleModelEngagement({
          modelId: input.modelId,
          type: input.type,
          setTo: input.setTo,
          userId,
        })
      : await toggleModelNotify({ ...input, userId });

    if (result) {
      await ctx.track.modelEngagement({
        type: 'Notify',
        modelId: input.modelId,
      });
    } else {
      await ctx.track.modelEngagement({
        type: 'Delete',
        modelId: input.modelId,
      });
    }
    await redis.del(`${REDIS_KEYS.USER.BASE}:${userId}:${REDIS_SUB_KEYS.USER.MODEL_ENGAGEMENTS}`);

    return result;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getLeaderboardHandler = async ({ input }: { input: GetAllSchema }) => {
  const { limit: take = DEFAULT_PAGE_SIZE, query, page } = input;
  const skip = page ? (page - 1) * take : undefined;

  try {
    const { items } = await getCreators({
      query,
      take,
      skip,
      excludeIds: [-1], // Exclude civitai user
      select: {
        id: true,
        image: true,
        username: true,
        links: {
          where: { user: { bannedAt: null } },
          select: {
            url: true,
            type: true,
          },
        },
        stats: {
          select: {
            downloadCountAllTime: true,
            thumbsUpCountAllTime: true,
            uploadCountAllTime: true,
          },
        },
        cosmetics: {
          where: { equippedAt: { not: null }, equippedToId: null },
          select: {
            cosmetic: {
              select: {
                id: true,
                data: true,
                type: true,
                source: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: { rank: { leaderboardRank: 'asc' } },
    });

    return items;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserTagsHandler = async ({
  input,
  ctx,
}: {
  input?: GetUserTagsSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = ctx.user;
    const user = await getUserById({
      id,
      select: {
        tagsEngaged: {
          where: input ? { type: input.type } : undefined,
          select: {
            tag: { select: { id: true, name: true } },
            type: !!input?.type ? true : undefined,
          },
        },
      },
    });
    if (!user) throw throwNotFoundError(`No user with id ${id}`);

    return user.tagsEngaged.map(({ tag }) => tag);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const toggleMuteHandler = async ({
  input,
  ctx,
}: {
  input: ToggleMuteInput;
  ctx: ProtectedContext;
}) => {
  if (!ctx.user.isModerator) throw throwAuthorizationError();

  const { id, setTo } = input;
  // The primary decides the direction: a replica behind the last mute or unmute would flip it back.
  const user = await getUserById({ id, select: { muted: true }, db: dbWrite });
  if (!user) throw throwNotFoundError(`No user with id ${id}`);
  if (setTo === user.muted)
    return { id, muted: user.muted, changed: false as const, sessionInvalidated: undefined };

  const updatedUser = user.muted
    ? await setUserMuted({ userId: id, muted: false, actorId: ctx.user.id })
    : await setUserMuted({ userId: id, muted: true });
  // The toggle has committed. A failure below must not surface, or a retried click flips it back.
  try {
    if (!user.muted)
      await trackModActivity(ctx.user.id, { entityType: 'user', entityId: id, activity: 'mute' });
    await ctx.track.userActivity({ type: user.muted ? 'Unmuted' : 'Muted', targetUserId: id });
  } catch (error) {
    logToAxiom({
      name: 'toggle-mute-audit-failed',
      type: 'error',
      message: (error as Error).message,
      details: { userId: id },
    });
  }

  return { ...updatedUser, changed: true as const };
};

export const toggleBanHandler = async ({
  input,
  ctx,
}: {
  input: ToggleBanUser;
  ctx: ProtectedContext;
}) => {
  if (!ctx.user.isModerator) throw throwAuthorizationError();

  if (input.type === 'contest') {
    if (!(await hasModeratorGrant(ctx.user, 'user.participation.ban')))
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'Changing a participation ban needs the "user.participation.ban" moderator permission.',
      });
    const setTo = input.setTo ?? !(await isParticipationBanned(input.id, dbWrite));
    return setParticipationBan({
      userId: input.id,
      action: setTo ? 'set' : 'clear',
      reason: removeTags(input.detailsInternal ?? ''),
      moderatorId: ctx.user.id,
    });
  }

  const updatedUser = await toggleBan({ ...input, userId: ctx.user.id, isModerator: true });

  if (updatedUser.changed)
    await ctx.track.userActivity({
      type: updatedUser.bannedAt ? 'Banned' : 'Unbanned',
      targetUserId: updatedUser.id,
    });

  return updatedUser;
};

export const getBanContentPreviewHandler = async ({
  input,
}: {
  input: GetBanContentPreviewInput;
  ctx: ProtectedContext;
}) => {
  return getBanContentPreview({ userId: input.userId });
};

type OwnedCosmetic<T> = WithClaimKey<T> & { equipped: boolean; withheld: boolean };

export const getUserCosmeticsHandler = async ({
  input,
  ctx,
}: {
  input?: GetUserCosmeticsSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { id: userId } = ctx.user;
    const { equipped = false } = input || {};
    const user = await getUserCosmetics({ equipped, userId });
    if (!user) throw throwNotFoundError(`No user with id ${userId}`);

    const inUseCosmeticEntities = user.cosmetics
      .map(({ equippedToId, equippedToType }) =>
        equippedToId && equippedToType
          ? { entityType: equippedToType, entityId: equippedToId }
          : null
      )
      .filter(isDefined);
    const coverImages = await getEntityCoverImage({
      entities: inUseCosmeticEntities,
      viewer: isSessionOrFullUserKey(ctx) ? ctx.user : undefined,
    });
    const withheld = await getWithheldCosmeticIds(user.cosmetics.map((x) => x.cosmetic.id));

    const cosmetics = user.cosmetics.reduce(
      (
        acc,
        {
          obtainedAt,
          equippedAt,
          equippedToId,
          equippedToType,
          claimKey,
          cosmetic,
          data: userData,
          forId,
          forType,
        }
      ) => {
        const { type, data, ...rest } = cosmetic;
        const sharedData = {
          ...rest,
          type,
          obtainedAt,
          claimKey,
          inUse: !!equippedToId,
          // Also set while a content decoration is placed (that is `inUse`). A withheld cosmetic still
          // worn from before withholding unequipped it shows to nobody, so it isn't equipped here either.
          equipped: !!equippedAt && !withheld.has(rest.id),
          withheld: withheld.has(rest.id),
          equippedToId,
          equippedToType,
          entityImage: coverImages.find(
            (x) => x.entityId === equippedToId && x.entityType === equippedToType
          ),
          forId,
          forType,
        };

        if (type === CosmeticType.Badge)
          acc.badges.push({ ...sharedData, data: data as BadgeCosmetic['data'] });
        else if (type === CosmeticType.NamePlate)
          acc.nameplates.push({ ...sharedData, data: data as NamePlateCosmetic['data'] });
        else if (type === CosmeticType.ProfileDecoration)
          acc.profileDecorations.push({
            ...sharedData,
            data: data as ContentDecorationCosmetic['data'],
          });
        else if (type === CosmeticType.ContentDecoration) {
          const contentDecorationData = data as ContentDecorationCosmetic['data'];
          const uData = userData as ContentDecorationCosmetic['data'];
          if (uData) {
            contentDecorationData.lights = uData.lights;
          }
          acc.contentDecorations.push({
            ...sharedData,
            data: contentDecorationData,
          });
        } else if (type === CosmeticType.ProfileBackground)
          acc.profileBackground.push({
            ...sharedData,
            data: data as ProfileBackgroundCosmetic['data'],
          });
        else if (type === CosmeticType.Sticker)
          acc.sticker.push({ ...sharedData, data: data as StickerCosmetic['data'] });
        else if (type === CosmeticType.CardDecoration)
          acc.cardDecorations.push({ ...sharedData, data: data as CardDecorationCosmetic['data'] });
        else if (type === CosmeticType.SidebarBackground)
          acc.sidebarBackgrounds.push({
            ...sharedData,
            data: data as SidebarBackgroundCosmetic['data'],
          });

        return acc;
      },
      {
        badges: [] as OwnedCosmetic<BadgeCosmetic>[],
        nameplates: [] as OwnedCosmetic<NamePlateCosmetic>[],
        profileDecorations: [] as OwnedCosmetic<ContentDecorationCosmetic>[],
        profileBackground: [] as OwnedCosmetic<ProfileBackgroundCosmetic>[],
        contentDecorations: [] as OwnedCosmetic<ContentDecorationCosmetic>[],
        sticker: [] as OwnedCosmetic<StickerCosmetic>[],
        cardDecorations: [] as OwnedCosmetic<CardDecorationCosmetic>[],
        sidebarBackgrounds: [] as OwnedCosmetic<SidebarBackgroundCosmetic>[],
      }
    );

    return cosmetics;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const toggleArticleEngagementHandler = async ({
  input,
  ctx,
}: {
  input: ToggleUserArticleEngagementsInput;
  ctx: ProtectedContext;
}) => {
  try {
    const on = await toggleUserArticleEngagement({ ...input, userId: ctx.user.id });
    // Not awaiting here to avoid slowing down the response
    ctx.track
      .articleEngagement({
        ...input,
        type: on ? input.type : `Delete${input.type}`,
      })
      .catch(handleLogError);

    return on;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const toggleBountyEngagementHandler = async ({
  input,
  ctx,
}: {
  input: ToggleUserBountyEngagementsInput;
  ctx: ProtectedContext;
}) => {
  try {
    const on = await toggleUserBountyEngagement({ ...input, userId: ctx.user.id });

    // Not awaiting here to avoid slowing down the response
    ctx.track
      .bountyEngagement({
        ...input,
        type: on ? input.type : `Delete${input.type}`,
      })
      .catch(handleLogError);

    return on;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const userByReferralCodeHandler = async ({ input }: { input: UserByReferralCodeSchema }) => {
  try {
    return await userByReferralCode(input);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const userRewardDetailsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    // TODO.Optimization: This will make multiple requests to redis, we could probably do it in one and make this faster. This will get slower as we add more Active rewards.
    // `visible` is compile-time ("the kind of reward we advertise"); a null here
    // is the runtime disable. Filtering `visible` first keeps an unadvertised
    // reward off the config read entirely.
    const rewardDetails = (
      await Promise.all(
        Object.values(rewards)
          .filter((x) => x.visible)
          .map((x) => x.getUserRewardDetails(ctx.user.id))
      )
    ).filter((x) => x !== null);

    // sort by `onDemand` first
    return orderBy(rewardDetails, ['onDemand', 'awardAmount'], ['desc', 'asc']);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const claimCosmeticHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = input;
    const { id: userId } = ctx.user;
    const cosmetic = await claimCosmetic({ id, userId });
    if (!cosmetic) throw throwNotFoundError(`No cosmetic with id ${id}`);

    // TODO: track with clickhouse?

    return cosmetic;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserPaymentMethodsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    let { customerId } = ctx.user;

    if (!ctx.user.email) {
      throw throwBadRequestError('User must have an email to get payment methods');
    }

    if (!customerId) {
      customerId = await createCustomer({
        ...ctx.user,
        email: ctx.user.email as string,
      });
    }

    const paymentMethods = getCustomerPaymentMethods(customerId);

    return paymentMethods;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const deleteUserPaymentMethodHandler = async ({
  input,
  ctx,
}: {
  input: PaymentMethodDeleteInput;
  ctx: ProtectedContext;
}) => {
  try {
    return deleteCustomerPaymentMethod({
      userId: ctx.user.id,
      isModerator: !!ctx.user.isModerator,
      ...input,
    });
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserFeatureFlagsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    const { id } = ctx.user;
    const { features } = await getUserSettings(id);

    // Shared pure overlay computation — also used by the SSR seed in _app
    // getInitialProps so the injected initialData byte-matches this response.
    return computeUserFeatureFlagsOverlay(
      features,
      ctx.features,
      getFliptGatedEligibility({ user: ctx.user, req: ctx.req })
    );
  } catch (error) {
    throw throwDbError(error);
  }
};

export const toggleUserFeatureFlagHandler = async ({
  input,
  ctx,
}: {
  input: ToggleFeatureInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = ctx.user;
    const { features = {} } = await getUserSettings(id);

    // The read decides what this ONE flag toggles to; it must not decide what gets
    // written. Only the toggled flag is sent, merged into `settings.features` by the
    // database, so a concurrent write to any other setting — or to another flag —
    // survives instead of being reverted to its read-time value.
    const current = features[input.feature] ?? defaultToggleableFeatures[input.feature];
    const value = input.value ?? !current;

    const settings = await patchUserSettings(id, {
      mergeInto: { features: { [input.feature]: value } },
    });
    if (value !== current) recordUserFeatureToggle(input.feature, value);

    return (settings.features ?? { [input.feature]: value }) as Partial<FeatureAccess>;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserSettingsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    const { id } = ctx.user;
    // Return JSON settings *and* the User-column content toggles so the client
    // can patch all of them in a single React Query cache on mutation success.
    const settings = await getUserContentSettings(id);

    return settings;
  } catch (error) {
    throw throwDbError(error);
  }
};

/**
 * Settings keys that `setUserSettingsInput` can write AND that the auth hub folds into the cached
 * SessionUser (`apps/auth/src/lib/server/auth/session-shape.ts` — its `settingsSchema` reads
 * `allowAds`, `isEarlyAdopter`). Writing one of these without busting
 * `session:data2:{id}` leaves the session serving the old value for the rest of its 4h TTL.
 * Keep this in sync with that schema.
 */
const SESSION_PROJECTED_SETTING_KEYS = ['allowAds', 'isEarlyAdopter'] as const;
const TOS_ACCEPTANCE_KEYS = [
  'tosLastSeenDate',
  'tosGreenLastSeenDate',
  'tosRedLastSeenDate',
] as const;

export const setUserSettingHandler = async ({
  input,
  ctx,
}: {
  input: SetUserSettingsInput;
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = ctx.user;
    const { tourSettings: tour, ...restInput } = input;

    if (restInput.assistantPersonality && !ctx.features.assistantPersonality) {
      throw throwAuthorizationError('You do not have permission to perform this action');
    }

    // Read for COMPARISON only — the two side effects below fire on a change, so they
    // need the previous value. Nothing read here is written back: the patch carries
    // only the keys this request is changing, and the database merges them onto
    // whatever the column holds at write time. Spreading the read snapshot into the
    // write is what used to revert a concurrent notice dismissal / feature toggle.
    const restSettings = await getUserSettings(id);
    const newSettings = await patchUserSettings(id, {
      ...splitSettingsPatch(restInput),
      // Two levels deep: `mergeInto` alone would still let two writes to the SAME
      // tour (e.g. a `currentStep` bump racing a `completed` write) clobber each
      // other, which is how a tour's completion got lost mid-flight in practice.
      ...(tour && Object.keys(tour).length ? { deepMergeInto: { tourSettings: tour } } : {}),
    });

    const privacyKeys = ['hideModelBuzz', 'hideModelDownloads', 'hideModelGenerations'] as const;
    const metricPrivacyChanged = privacyKeys.some(
      (k) => k in restInput && (restSettings as Record<string, unknown>)[k] !== restInput[k]
    );
    if (metricPrivacyChanged) await queueModelMetricPrivacyReindex(id);
    if (showcaseOptOutChanged(restSettings, restInput)) {
      const { bustVersionShowcasesForUser } = await import(
        '~/server/services/version-showcase.service'
      );
      await bustVersionShowcasesForUser(id);
    }

    // Some settings keys are PROJECTED ONTO THE SESSION by the auth hub — `shapeSessionUser`
    // reads `allowAds` and `isEarlyAdopter` out of `User.settings` and
    // folds them into the SessionUser — and the hub caches that projection in
    // `session:data2:{id}` for 4h. Without a bust the toggle reads as instantly applied
    // client-side (the `getSettings` cache is patched optimistically) while every session
    // read — and every Flipt evaluation built from it — keeps the OLD value until the entry
    // expires: the toggle appears to do nothing. `refreshSession` busts that cache and
    // signals the browser to re-pull. Awaited so the bust lands before the mutation returns;
    // same reason `updateContentSettings` awaits its own call.
    //
    // 🔴 This used to name `isEarlyAdopter` as "the one settings key projected onto the
    // session". It was not: `allowAds` is projected too and is writable through THIS
    // endpoint's schema, so turning ads off left the session serving `allowAds: true` for up
    // to 4h. The gate is a set now, so adding a projected key is one edit here rather than a
    // silent re-introduction of the same bug (#4298's defect class).
    //
    // Gated on a CHANGE, not on key presence, and compared against `restInput` — the keys
    // THIS request sent — rather than against the stored blob. Mirrors the
    // `metricPrivacyChanged` comparison directly above. (The payload no longer carries the
    // whole blob, so a presence check on it would no longer fire on unrelated toggles the
    // way it did when this handler rewrote everything; the change comparison is still the
    // right test, because re-sending the value a user already holds is not a change.)
    const sessionProjectedSettingChanged = SESSION_PROJECTED_SETTING_KEYS.some(
      (key) => key in restInput && restSettings[key] !== restInput[key]
    );
    // Best-effort — the settings write above has already committed, so an invalidation failure must not
    // reach the `throwDbError` below and report a succeeded mutation as a 500. Staleness is bounded by
    // the cached entry's own TTL; a misreported write is not bounded by anything.
    if (sessionProjectedSettingChanged)
      await refreshSession(id, { caller: 'profile' }).catch(handleLogError);

    // The site-wide ToS-update modal records acceptance through this write alone, so the strike-mute
    // release must run here too.
    const acceptedTos = TOS_ACCEPTANCE_KEYS.some((key) => restInput[key] !== undefined);
    if (acceptedTos && couldAwaitTosReacceptance(ctx.user))
      await releaseStrikeMuteOnTosAcceptance(id).catch(handleLogError);

    return newSettings;
  } catch (error) {
    throw throwDbError(error);
  }
};

export const dismissAlertHandler = async ({
  input,
  ctx,
}: {
  input: { alertId: string; dismiss: boolean };
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = ctx.user;
    // One statement, computed over the stored array. The array is never read into
    // JS, so two dismissals of different notices arriving together both land.
    await setAlertDismissed(id, input.alertId, input.dismiss);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const restoreAlertHandler = async ({
  input,
  ctx,
}: {
  input: { alertId: string };
  ctx: ProtectedContext;
}) => {
  try {
    const { id } = ctx.user;
    // Same write path as `dismissAlert({ dismiss: false })`. It previously went through
    // the whole-blob merge instead, which had a second defect: `removeEmpty` drops an
    // EMPTY array, so restoring the user's last remaining dismissal wrote nothing at
    // all and the notice stayed hidden.
    await setAlertDismissed(id, input.alertId, false);
  } catch (error) {
    throw throwDbError(error);
  }
};

export const getUserBookmarkCollectionsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  return getUserBookmarkCollections({ userId: ctx.user.id });
};

export const getUserPurchasedRewardsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  try {
    return getUserPurchasedRewards({
      userId: ctx.user.id,
    });
  } catch (error) {
    throw throwDbError(error);
  }
};

export async function setEventPointsExclusionHandler({
  input,
}: {
  input: SetLeaderboardEligibilitySchema;
}) {
  await setEventPointsExclusion(input);
}

export async function setLeaderboardEligibilityHandler({
  ctx,
  input,
}: {
  ctx: ProtectedContext;
  input: SetLeaderboardEligibilitySchema;
}) {
  await setLeaderboardEligibility(input);
  await ctx.track.userActivity({
    type: input.setTo ? 'ExcludedFromLeaderboard' : 'UnexcludedFromLeaderboard',
    targetUserId: input.id,
  });
}
