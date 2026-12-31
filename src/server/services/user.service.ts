import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { PROFILE_CLEAR_FIELDS } from '~/server/schema/moderator/user';
import { markUserDealUploadsRemovedSql } from '~/server/services/creator-service-deal-file-retention';
import {
  assertCollectionItemsVisibleToViewer,
  type CollectionItemKey,
} from '~/server/services/collection-item-visibility';
import {
  FEEDBACK_CAPTURE_OWNER_REFUSAL,
  isFeedbackCaptureOwner,
} from '@civitai/shared/feedback-capture';
import {
  fallbackUserImageColumn,
  servableProfilePictureSql,
} from '~/server/services/profile-picture.sql';
import { clearHeldUserImages, getPictureUserIds } from '~/server/services/held-image-keys';
import { alertRefreshStepFailure } from '~/server/services/profile-picture-refresh-alert';
import {
  getModerationAccountId,
  isReservedModerationUsername,
  resemblesReservedModerationUsername,
} from '~/server/auth/moderation-account';
import { Prisma } from '@prisma/client';
import {
  afterCommentsV3Deleted,
  deleteCommentsV3,
  setUserCommentsV3Tos,
} from '~/server/services/commentv3/moderation.service';

import {
  recordCurrentModelOwnersSql,
  recordModelOwnershipSql,
} from '~/server/services/model-ownership.sql';
import { bannedUserUnpublishMeta } from '~/server/common/model-moderator-action';
import {
  deleteModel3DsOfUserQuery,
  unpublishModel3DsOfBannedUser,
} from '~/server/services/model3d.service';
import { PURGE_ARCHIVE_REFUSAL } from '@civitai/shared/account-action-texts';
import {
  bountyUnpaidAwardTableExists,
  openUnpaidBountyAwardSql,
  payoutPendingSql,
} from '~/server/services/bounty-payout-lock';
import { TRPCError } from '@trpc/server';
import { isEqual, uniq } from 'lodash-es';
import { trackModActivity } from '~/server/services/moderator.service';
import { imageCollectionType } from '~/server/services/collection.service';
import { assertNotMemorialized, metaWithoutMemorialSql } from '~/server/services/memorial.service';
import { notifyModAlert } from '~/server/common/mod-alert';
import {
  disableOauthForBannedUser,
  revokeAppAccessForBannedUser,
} from '~/server/services/ban-access-cleanup.service';
import dayjs from '~/shared/utils/dayjs';
import {
  banReasonDetails,
  banReasonsAlwaysRemovingMedia,
  CacheTTL,
  constants,
  USERS_SEARCH_INDEX,
} from '~/server/common/constants';
import { moderationActionEmail } from '~/server/email/templates';
import {
  BanReasonCode,
  BlockedReason,
  NotificationCategory,
  NsfwLevel,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { clickhouse } from '~/server/clickhouse/client';
import { clickhouseDownloads } from '~/server/clickhouse/downloads-client';
import { readsDedicatedDownloadsClickhouse } from '~/server/services/downloads-clickhouse';
import { listModelEngagements } from '@civitai/db-queries/model';
import {
  deletePostRows,
  splitLifted,
  type DeleteActor,
  type LiftedRow,
} from '@civitai/db-queries/content-deletion';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { fromPrismaSql } from '~/server/db/prisma-sql-kysely';
import { dbRead, dbWrite } from '~/server/db/client';
import { evictHomeBlocksForImages } from '~/server/services/home-block-cache.service';
import {
  participationBannedAtSql,
  participationBannedSql,
} from '~/server/services/participation-ban';
import {
  onModelReviewsChanged,
  onStorySparkPostsHidden,
  onStorySparkPostsRestored,
} from '~/server/events/points/hooks';
import { syncEventRosterMember } from '~/server/events/points/roster-sync';
import { syncOwnerEventHats } from '~/server/events/points/sync';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { readModelVersionEngagementsViaKysely } from '~/server/services/hot-reads-6.reads';
import {
  readUserCosmeticsViaKysely,
  readUserCosmeticsViaPrisma,
} from '~/server/services/hot-reads-8.reads';

import { preventReplicationLag, preventReplicationLagBatch } from '~/server/db/db-lag-helpers';
import { logToAxiom, safeError } from '~/server/logging/client';
import { isTransientMeiliError, searchClient, withMeili } from '~/server/meilisearch/client';
import { dbReadFallbackCounter, userUpdateCounter } from '~/server/prom/client';
import {
  articleMetrics,
  modelCollectionMetrics,
  modelMetrics,
  postMetrics,
  userMetrics,
} from '~/server/metrics';
import type { NotifDetailsFollowedBy } from '~/server/notifications/follow.notifications';
import type { DetailsCanceledBid } from '~/server/notifications/auction.notifications';
import { updatePaddleCustomerEmail } from '~/server/paddle/client';
import {
  cosmeticCache,
  dataForModelsCache,
  profilePictureCache,
  userBasicCache,
  userCosmeticCache,
  setUserFollowCached,
  userDownloadsCache,
  userFollowsCache,
} from '~/server/redis/caches';
import { REDIS_KEYS } from '~/server/redis/client';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type {
  DeleteUserInput,
  GetAllUsersInput,
  GetByUsernameSchema,
  GetUserCosmeticsSchema,
  GetUserListSchema,
  RestoreUserInput,
  ToggleBanUser,
  ToggleUserBountyEngagementsInput,
  UpdateContentSettingsInput,
  UserContentSettings,
  UserMeta,
  UserSettingsInput,
} from '~/server/schema/user.schema';
import {
  articlesSearchIndex,
  bountiesSearchIndex,
  collectionsSearchIndex,
  imagesMetricsSearchIndex,
  modelsSearchIndex,
  usersSearchIndex,
} from '~/server/search-index';
import { queueOwnedContentUpdate } from '~/server/search-index/user-content-reindex';
import { queueWornCosmeticsUpdate } from '~/server/search-index/users.search-index';
import { purchasableRewardDetails } from '~/server/selectors/purchasableReward.selector';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';
import { simpleUserSelect, userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import { refundBidsForVersions } from '~/server/services/auction.service';
import { bustUserMetricPrivacyDefaultsCache } from '~/server/services/creator-membership.service';
import {
  isCosmeticAvailable,
  refuseIfWithheldAfterEquip,
} from '~/server/services/cosmetic.service';
import { grantDefaultCosmetics } from '~/server/services/default-cosmetics.service';
import {
  WITHHELD_COSMETIC_ERROR,
  getWithheldCosmeticIds,
} from '~/server/services/creator-shop-withheld';
import { bustModelSaleCacheForModels } from '~/server/services/paid-access.service';
import {
  countPendingAccountDeletionImageRestores,
  disarmAccountDeletionImagePurge,
  lockAccountDeletionPendingDeletes,
  releaseAccountDeletionPendingDeletes,
  recordPendingImageRestore,
} from '~/server/services/account-deletion-images';
import { clearAccountDeletionImageMarkers } from '~/server/services/account-deletion-image-markers';
import {
  afterCsamImageBlock,
  CSAM_IMAGE_BLOCK,
  deleteImages,
  refreshLiftedKeptHides,
} from '~/server/services/image.service';
import {
  refreshHasReceivedReviews,
  refreshHasReceivedReviewsForModels,
  refreshOwnedStickerCache,
  userContentOverviewCache,
  userModelCountCache,
} from '~/server/redis/caches';
import { createNotification } from '~/server/services/notification.service';
import { createBuzzTransactionMany } from '~/server/services/buzz.service';
import { TransactionType } from '~/shared/constants/buzz.constants';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import {
  EVENT_POINTS_EXCLUDED_FROM_META_KEY,
  UserFlag,
} from '~/shared/constants/user-flags.constants';
import { isEventDecorationData } from '~/shared/constants/event-decoration.constants';
import { chunkIds } from '~/utils/array-helpers';
import { formatDate } from '~/utils/date-helpers';
import {
  cancelAllPaddleSubscriptions,
  cancelSubscriptionPlan,
} from '~/server/services/paddle.service';
import {
  BlockedByUsers,
  BlockedUsers,
  HiddenModels,
  HiddenUsers,
} from '~/server/services/user-preferences.service';
import { clearUserEngagement } from '~/server/services/user-engagement';
import { lockUserRow } from '~/server/services/user-row-lock';
import { createCachedObject, fetchThroughCache } from '~/server/utils/cache-helpers';
import { bustRatingTotalsCache } from '~/server/services/resourceReview.cache';
import { syncReviewsOfMovedPosts } from '~/server/services/resourceReview.visibility';
import { revokeRunnerAuthorizations } from '@civitai/db-queries/recipe-runner';
import {
  handleLogError,
  isPrismaUniqueViolation,
  throwBadRequestError,
  throwConflictError,
  throwInternalServerError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { imageRemovalMode, PRIOR_INGESTION_KEY } from '~/server/utils/image-removal-mode';
import { csamBlockedSql, withoutGraceMarkersSql } from '~/server/common/image-visibility';
import { strangerCoverPicker } from '~/server/services/collection-cover-visibility';
import { generateKey, generateSecretHash } from '~/server/utils/key-generator';
import {
  DEFAULT_PAGE_SIZE,
  getPagination,
  getPagingData,
  takeIdCursorPage,
} from '~/server/utils/pagination-helpers';
import { invalidateSession, refreshSession } from '~/server/auth/session-invalidation';
import { revokeUserTokens } from '~/server/services/user-token-revocation.service';
import { forgetGenerationToken } from '~/server/services/api-key.service';
import { getNsfwLevelDeprecatedReverseMapping } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import type { BountyEngagementType, ModelEngagementType } from '~/shared/utils/prisma/enums';
import {
  ArticleEngagementType,
  CollectionMode,
  CollectionType,
  CosmeticSource,
  CosmeticType,
  ModelStatus,
  UserEngagementType,
} from '~/shared/utils/prisma/enums';
import { assertEmailAllowed } from '~/server/services/blocklist.service';
import { removeEmpty } from '~/utils/object-helpers';
import { isDefined } from '~/utils/type-guards';
import { profileImageSelect } from '../selectors/image.selector';
import type {
  ToggleUserArticleEngagementsInput,
  UserByReferralCodeSchema,
  UserSettingsSchema,
} from './../schema/user.schema';
import { removeUserContentFromSearchIndex } from '~/server/meilisearch/util';
import { cancelSubscription, reinstateSubscription } from '~/server/services/stripe.service';
import {
  clearBlockInstancesForPublisher,
  revokeBlockInstancesForPublisher,
} from '~/server/services/blocks/publisher-ban-revocation.service';
import { queueScamScan } from '~/server/services/text-scan/scam-scan-queue';
import { releaseUserMute, type MuteReleaseActivity } from '~/server/services/mute-release.service';
import {
  closeGenerationRestrictionsOfDeletedAccount,
  reopenGenerationRestrictionsOfRestoredAccount,
} from '~/server/services/user-restriction.service';
import {
  bustUserCreator,
  bustUserCreatorCache,
  fetchUserCreator,
  getCachedUserCreator,
} from '~/server/services/user-creator.service';
import {
  getShowcaseHatForUser,
  getShowcaseHatsForUsers,
  type ShowcaseHat,
} from '~/server/events/showcase-hat';
import { asJsonbObject, asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { withTimeoutFallback } from '~/server/utils/timeout-helpers';
import { postHoldsHeldTextSql } from '~/server/services/post-text-hold';
import { folderRowsWithoutNames } from '~/server/schema/profile-folders.schema';
import { withVersionAirBust } from '~/server/services/orchestrator/version-air-bust';

export const getUsersByIds = async (userIds: number[]) => {
  const users = await dbRead.user.findMany({
    where: { id: { in: userIds } },
    select: {
      id: true,
      username: true,
      email: true,
      isModerator: true,
      image: true,
      profilePicture: {
        select: profileImageSelect,
      },
    },
  });
  return users.map(({ id, username, email, isModerator, image, profilePicture }) => ({
    id,
    username,
    email,
    avatarUrl: profilePicture?.url ?? image,
    isModerator,
  }));
};

export type UserCreator = NonNullable<AsyncReturnType<typeof getUserCreator>>;
export const getUserCreator = async ({
  leaderboardId,
  isModerator,
  ...where
}: {
  username?: string;
  id?: number;
  leaderboardId?: string;
  isModerator?: boolean;
}) => {
  // An id on its own is the hot shape (creator card, header) and is served from a short-TTL
  // per-user cache; what invalidates it is documented on `userCreatorCache`. A username lookup
  // reads the database as before.
  const creator =
    where.id !== undefined && where.username === undefined
      ? await getCachedUserCreator(where.id)
      : await fetchUserCreator(where);
  if (!creator) return creator;
  // Read beside the cached card, not inside it, so the card's own invalidation stays as it is.
  return { ...creator, showcaseHat: await getShowcaseHatForUser(creator.id) };
};

type UserSearchResult = {
  id: number;
  username: string;
  deletedAt?: Date;
  profilePicture?: { url: string; nsfwLevel: NsfwLevel };
  image?: string;
};

export async function getUsersWithSearch({
  limit = 10,
  query,
  ids,
  excludedUserIds,
}: GetAllUsersInput) {
  if (!searchClient) throw new Error('Search client not available');

  const filters: string[] = [];
  if (ids?.length) filters.push(`id IN [${ids.join(',')}]`);
  if (!!excludedUserIds?.length) filters.push(`id NOT IN [${excludedUserIds.join(',')}]`);

  let results;
  try {
    // Narrow withMeili wrap to the SDK call only — this is a user-facing tRPC
    // path (user.getAll). Under Meilisearch brownout an unwrapped .search() can
    // hang ~30s, the same failure mode that bled api-primary to kubelet SIGKILL
    // on 2026-05-29. Follow-up to PR #2351, which wrapped the image-feed call
    // sites but missed this one.
    results = await withMeili('search', () =>
      searchClient!.index(USERS_SEARCH_INDEX).search<UserSearchResult>(query, {
        limit: Math.round(limit * 1.5),
        filter: filters.join(' AND '),
        attributesToRetrieve: ['id', 'username', 'deletedAt', 'profilePicture'],
      })
    );
  } catch (err) {
    // Mirror /api/v1/images (#2759/#2765): surface a fast, retryable 503 via
    // TRPCError SERVICE_UNAVAILABLE so the client can retry instead of waiting
    // on Traefik's 30s router timeout. (Was TIMEOUT/408 under tRPC v10, which
    // lacked SERVICE_UNAVAILABLE; v11 has it.)
    //
    // Widened from `instanceof MeiliCallTimeoutError` to isTransientMeiliError:
    // the timeout-wrapper only covers civitai's own MeiliCallTimeoutError, but a
    // Meilisearch brownout also throws the SDK's OWN transient error types
    // (MeiliSearchCommunicationError with statusCode=408/503, MeiliSearchApiError
    // with a gateway httpStatus, MeiliSearchTimeOutError, network ECONNRESET, …).
    // Those fell through this branch as raw Errors → throwDbError wrapped them as
    // TRPCError INTERNAL_SERVER_ERROR → the handler emitted a raw 500 (the top
    // REST 500 source on the ?query= path). Converting them here preserves the
    // "transient" signal as SERVICE_UNAVAILABLE through throwDbError (which
    // re-throws an existing TRPCError unchanged) so the handler maps it to 503.
    // Non-transient errors (malformed filter / auth / real app bug) are NOT
    // matched and continue to surface as their real status (500).
    if (isTransientMeiliError(err)) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: 'User search is temporarily overloaded — please retry.',
        cause: err,
      });
    }
    throw err;
  }

  return results.hits
    .filter((x) => !x.deletedAt)
    .map(({ deletedAt, profilePicture, image: _legacyImage, ...user }) => ({
      ...user,
      avatarUrl: profilePicture?.url,
      avatarNsfw: profilePicture?.nsfwLevel ?? 0,
      meta: null,
    }))
    .slice(0, limit);
}

type GetUsersRow = {
  id: number;
  username: string;
  status: 'active' | 'banned' | 'muted' | 'deleted' | undefined;
  avatarUrl: string | undefined;
  avatarNsfwLevel: number;
  meta: UserMeta | undefined;
};

// Caution! this query is exposed to the public API, only non-sensitive data should be returned
export const getUsers = async ({
  limit,
  query,
  email,
  ids,
  include,
  excludedUserIds,
  contestBanned,
}: GetAllUsersInput) => {
  const select = ['u.id', 'u.username'];
  if (include?.includes('status'))
    select.push(`
      CASE
        WHEN u."deletedAt" IS NOT NULL THEN 'deleted'
        WHEN u."bannedAt" IS NOT NULL THEN 'banned'
        WHEN u.muted IS TRUE THEN 'muted'
        ELSE 'active'
      END AS status`);
  if (include?.includes('avatar'))
    select.push(
      `COALESCE(i.url, ${fallbackUserImageColumn}) AS "avatarUrl"`,
      'COALESCE(i."nsfwLevel", 0) AS "avatarNsfwLevel"'
    );

  if (contestBanned) {
    // The memorial record is for `user.memorialize` holders, not every moderator.
    select.push(`${metaWithoutMemorialSql('u."meta"')} AS "meta"`);
  }

  // The contest-ban list is a WINDOW over a set larger than itself, so without an order it showed an
  // arbitrary twenty of them and a ban that had just succeeded landed anywhere — which is why it read
  // as "the ban did nothing". Newest ban first is the only order that makes the write visible.
  // `bannedAt` is an ISO-8601 UTC string, so the text sort is chronological; every row carries one
  // (checked against production).
  const orderBy = contestBanned
    ? Prisma.sql`ORDER BY ${participationBannedAtSql} DESC`
    : query
    ? Prisma.sql`ORDER BY LENGTH(username) ASC`
    : Prisma.empty;

  // ORDER BY goes after every predicate. It used to share a line with `u."id" != -1`, above the
  // `contestBanned` clause, so a caller passing both emitted `... ORDER BY ... AND ...` and Postgres
  // rejected the statement with 42601. `user.getAll` routes here whenever a moderator sets
  // `contestBanned`, and `query` is on the same input schema, so that combination is reachable.
  const result = await dbRead.$queryRaw<GetUsersRow[]>`
    SELECT ${Prisma.raw(select.join(','))}
    FROM "User" u
      ${
        include?.includes('avatar')
          ? Prisma.sql`LEFT JOIN "Image" i ON i.id = u."profilePictureId" AND ${servableProfilePictureSql}`
          : Prisma.empty
      }
    WHERE ${ids && ids.length > 0 ? Prisma.sql`u.id IN (${Prisma.join(ids)})` : Prisma.sql`TRUE`}
      AND ${query ? Prisma.sql`u.username LIKE ${query + '%'}` : Prisma.sql`TRUE`}
      AND ${email ? Prisma.sql`u.email ILIKE ${email + '%'}` : Prisma.sql`TRUE`}
      AND ${
        excludedUserIds && excludedUserIds.length > 0
          ? Prisma.sql`u.id != ALL(${excludedUserIds}::int[])`
          : Prisma.sql`TRUE`
      }
      AND u."deletedAt" IS NULL
      AND u."id" != -1
      AND ${contestBanned ? participationBannedSql() : Prisma.sql`TRUE`}
      ${orderBy}
      ${Prisma.raw(limit ? 'LIMIT ' + limit : '')}
  `;

  return result.map((user) => ({
    ...user,
    avatarNsfw: getNsfwLevelDeprecatedReverseMapping(user.avatarNsfwLevel),
  }));
};

export const getUserById = <TSelect extends Prisma.UserSelect = Prisma.UserSelect>({
  id,
  select,
  db = dbRead,
}: GetByIdInput & { select: TSelect; db?: typeof dbRead }) => {
  return db.user.findUnique({
    where: { id },
    select,
  });
};

export const getUserByUsername = <TSelect extends Prisma.UserSelect = Prisma.UserSelect>({
  username,
  select,
}: GetByUsernameSchema & { select: TSelect }) => {
  return dbRead.user.findFirst({
    where: { username, deletedAt: null, id: { not: -1 } },
    select,
  });
};

export { isUsernamePermitted } from '~/server/services/username-permitted';

/**
 * Before a moderator clears, edits or bans away another user's profile text or links: when the user
 * is named on a CSAM report, or `alwaysArchive` is set, `archive` stores
 * the current text and links, and this throws if it rejects so the change does not happen. If they
 * change during an upload they are archived again, up to three uploads, after which this refuses. Returns what the last `archive` call resolved to, or
 * undefined when nothing was archived.
 */
export async function archiveProfileBeforeModeratorChange<TStored = unknown>({
  userId,
  actorId,
  fields,
  archive,
  alwaysArchive = false,
}: {
  userId: number;
  actorId: ProfileClearSnapshot['actorId'];
  fields: ProfileClearSnapshot['clearedFields'];
  archive: (snapshot: ProfileClearSnapshot) => Promise<TStored>;
  alwaysArchive?: boolean;
}): Promise<TStored | undefined> {
  const idText = String(userId);
  const mustArchive =
    alwaysArchive ||
    // primary: a report made a moment ago must not let this change skip the archive.
    // Anything but an explicit false (no row, a NULL) counts as named.
    (
      await dbWrite.$queryRaw<{ named: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM "CsamReport" r
          WHERE r."userId" = ${userId}
            OR r.details ->> 'secondaryUserId' = ${idText}
        ) AS named
      `
    )[0]?.named !== false;
  let stored: TStored | undefined;
  if (mustArchive) {
    let archived: Pick<ProfileClearSnapshot, 'profile' | 'links'> | null = null;
    for (let attempt = 0; ; attempt++) {
      const [profile, links] = await Promise.all([
        // primary: the archived text must be the text this call changes.
        dbWrite.userProfile.findUnique({
          where: { userId },
          select: PROFILE_CLEAR_SNAPSHOT_SELECT,
        }),
        // primary: as above, for the user's social and sponsorship links.
        dbWrite.userLink.findMany({
          where: { userId },
          select: { id: true, url: true, type: true },
          orderBy: { id: 'asc' },
        }),
      ]);
      const current = { profile, links };
      if ((!profile && !links.length) || (archived && isEqual(current, archived))) break;
      if (attempt === 3) throw new Error(`profile ${userId} kept changing while it was archived`);
      stored = await archive({ userId, actorId, clearedFields: fields, ...current });
      archived = current;
    }
  }
  return stored;
}

/** A content wipe refused because its profile archive failed; nothing was deleted. */
export class ProfileArchiveRefusedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(PURGE_ARCHIVE_REFUSAL, options);
    this.name = 'ProfileArchiveRefusedError';
  }
}

/** A user's profile text and links as stored just before a moderator clear, edit or ban changes them. */
export type ProfileClearSnapshot = {
  userId: number;
  /** null: a content wipe ordered through the secret-authed webhook, which names no user. */
  actorId: number | null;
  clearedFields: (ProfileClearField | 'links')[];
  /** Social and sponsorship links: offsite contact and payment details. */
  links: { id: number; url: string; type: string }[];
  profile: null | {
    bio: string | null;
    message: string | null;
    messageAddedAt: Date | null;
    sfwBio: string | null;
    sfwMessage: string | null;
    location: string | null;
    showcaseSections: Prisma.JsonValue;
    showcaseItems: Prisma.JsonValue;
    folderRows: Prisma.JsonValue;
    about: string | null;
  };
};
export type ProfileClearField = (typeof PROFILE_CLEAR_FIELDS)[number];
const PROFILE_CLEAR_SNAPSHOT_SELECT = {
  bio: true,
  message: true,
  messageAddedAt: true,
  sfwBio: true,
  sfwMessage: true,
  location: true,
  showcaseSections: true,
  showcaseItems: true,
  folderRows: true,
  about: true,
} as const;

/**
 * Mod-driven: clear the named public profile fields (location/bio/message/showcaseSections/folderRows/about) on
 * UserProfile. Throws on an empty list. No-op if no UserProfile row exists yet.
 *
 * Clearing bio/message also clears its SFW (civitai.com) override — otherwise the
 * copy a moderator just removed keeps rendering on the green domain.
 *
 * For a user `archiveProfileBeforeModeratorChange` holds, or when `alwaysArchive` is set, `archive`
 * stores the text first and the clear does not happen if it rejects. A clear that changed a row
 * records who ran it in `ModActivity` in the same transaction, so a clear whose record fails is
 * rolled back and throws.
 */
export async function clearUserProfileFields({
  userId,
  fields,
  actorId,
  archive,
  alwaysArchive = false,
}: {
  userId: number;
  fields: ProfileClearField[];
  actorId: number;
  archive: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
  alwaysArchive?: boolean;
}) {
  if (!fields?.length) throw new Error('clearUserProfileFields needs at least one field');

  await archiveProfileBeforeModeratorChange({ userId, actorId, fields, archive, alwaysArchive });

  const data: Prisma.UserProfileUpdateInput = {};
  if (fields.includes('location')) data.location = null;
  if (fields.includes('bio')) {
    data.bio = null;
    data.sfwBio = null;
  }
  if (fields.includes('message')) {
    data.message = null;
    data.sfwMessage = null;
    data.sfwMessageAddedAt = null;
  }
  if (fields.includes('showcaseSections')) data.showcaseSections = [];
  if (fields.includes('about')) data.about = null;
  const updated = await dbWrite.$transaction(async (tx) => {
    if (fields.includes('folderRows')) {
      // Row names are the text; which folders the owner hid is not, so a clear keeps it.
      const stored = await tx.userProfile.findUnique({
        where: { userId },
        select: { folderRows: true },
      });
      data.folderRows = folderRowsWithoutNames(stored?.folderRows);
    }
    const { count } = await tx.userProfile.updateMany({ where: { userId }, data });
    if (count > 0)
      await trackModActivity(
        actorId,
        { entityType: 'user', activity: 'clearProfile', entityId: userId },
        tx
      );
    return count > 0;
  });
  return { updated };
}

/**
 * Mod-driven: removes one of a user's social or sponsorship links. Archived first, refused if the
 * archive fails, and recorded in the same transaction, as `clearUserProfileFields` is.
 */
export async function removeUserLinkAsModerator({
  userId,
  linkId,
  actorId,
  archive,
}: {
  userId: number;
  linkId: number;
  actorId: number;
  archive: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
}) {
  await archiveProfileBeforeModeratorChange({ userId, actorId, fields: ['links'], archive });
  // Scoped by owner too: an id alone could take another account's link.
  // One transaction with its record: a removal whose record fails is rolled back and throws.
  const removed = await dbWrite.$transaction(async (tx) => {
    const { count } = await tx.userLink.deleteMany({ where: { id: linkId, userId } });
    if (count > 0)
      await trackModActivity(
        actorId,
        { entityType: 'user', activity: 'removeLink', entityId: userId },
        tx
      );
    return count > 0;
  });
  if (removed) await bustUserCreator(userId).catch(handleLogError);
  return { removed };
}

/**
 * A moderator's mute, timed or not.
 *
 * `mutedAt` is what marks it as a person's decision: every automatic path (strike escalation, prompt
 * auditing, scam auto-mute) leaves it null, and `evaluateStrikeEscalation` will neither lift nor shorten
 * a mute that has it. `processTimedUnmutes` still lifts an expiry on time — that is the point of a timed
 * mute — and clears `mutedAt` with it.
 *
 * The unmute half is `releaseUserMute`, which needs the acting moderator.
 */
export async function setUserMuted(
  args:
    | { userId: number; muted: true; expiresAt?: Date | null }
    | { userId: number; muted: false; actorId: number; activity?: MuteReleaseActivity }
) {
  if (!args.muted) {
    const result = await releaseUserMute({
      userId: args.userId,
      actorId: args.actorId,
      activity: args.activity,
      updateSource: 'retool:unmute',
    });
    if (!result.released) throw new Error(`No user with id ${args.userId}`);
    return { ...result.user, sessionInvalidated: true };
  }
  if (isFeedbackCaptureOwner(args.userId))
    throw throwBadRequestError(FEEDBACK_CAPTURE_OWNER_REFUSAL);

  // A repeated mute (the REST route's retry) keeps the moderator's original `mutedAt`.
  const current = await dbWrite.user.findUnique({
    where: { id: args.userId },
    select: { muted: true, mutedAt: true },
  });
  const user = await updateUserById({
    id: args.userId,
    data: {
      muted: true,
      mutedAt: (current?.muted && current.mutedAt) || new Date(),
      ...(args.expiresAt !== undefined ? { muteExpiresAt: args.expiresAt } : {}),
    },
    updateSource: 'retool:mute',
  });
  const { afterAccountStandingChanged } = await import(
    '~/server/services/account-standing.service'
  );
  // Never throws from here: the mute has committed, and a caller that retries a toggle would undo it.
  const sessionInvalidated = await afterAccountStandingChanged(args.userId, {
    kind: 'invalidate',
    caller: 'moderation',
  });
  return { ...user, sessionInvalidated };
}

/**
 * Privileged: set the moderator flag on a user. Caller is responsible for
 * super-admin allowlist gating (handled by RetoolEndpoint).
 *
 * Rejects self-action: a moderator cannot demote (or escalate) themselves —
 * stops mid-flow session strandings and forces the change to go through a
 * second operator with audit trail intact.
 */
export async function setUserModerator({
  userId,
  isModerator,
  actorId,
}: {
  userId: number;
  isModerator: boolean;
  actorId: number;
}) {
  if (userId === actorId) {
    throw new Error('Cannot modify your own moderator status — ask another operator.');
  }
  const user = await updateUserById({
    id: userId,
    data: { isModerator },
    updateSource: 'retool:setModerator',
  });
  const { invalidateSession } = await import('~/server/auth/session-invalidation');
  await invalidateSession(userId, 'admin');
  return user;
}

/**
 * Privileged: forcibly update username / email / display name. Bypasses the
 * "don't overwrite existing email" guard on `updateUserById` because the whole
 * point of this endpoint is letting mods correct identity fields.
 *
 * Uniqueness enforcement is delegated to the DB constraints on User (username
 * + email) — Prisma will throw a P2002 which surfaces as a 500 with the
 * conflicting target.
 */
export async function forceUpdateUserIdentity({
  userId,
  username,
  email,
  name,
}: {
  userId: number;
  username?: string;
  email?: string;
  name?: string;
}) {
  const data: Prisma.UserUpdateInput = {};
  if (username !== undefined) data.username = username;
  if (email !== undefined) data.email = email;
  if (name !== undefined) data.name = name;
  if (Object.keys(data).length === 0) return { updated: false };

  const previousUsername =
    username !== undefined
      ? (await dbWrite.user.findUnique({ where: { id: userId }, select: { username: true } }))
          ?.username
      : undefined;

  let user;
  try {
    user = await dbWrite.user.update({
      where: { id: userId },
      data,
      omit: { subscriptionId: true },
    });
  } catch (error) {
    // Translate Prisma unique-constraint violations into a 4xx for callers.
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    ) {
      const target = ((error as { meta?: { target?: string[] } }).meta?.target ?? []).join(', ');
      throw throwBadRequestError(`Unique constraint failed${target ? ` on ${target}` : ''}`);
    }
    throw error;
  }
  userUpdateCounter?.inc({ location: 'user.service:forceUpdateUserIdentity' });

  if (data.username !== undefined || data.name !== undefined) {
    await deleteBasicDataForUser(userId);
    // 🔴 A moderator-forced rename has to reach the search index, and NOTHING else will take
    // it there. The incremental user-index sync scans on `createdAt`, so it never revisits an
    // existing row, and the nightly reconciler only checks whether an id still qualifies — it
    // never refreshes a field. Without this enqueue the index serves the OLD username
    // indefinitely, which is exactly how a renamed account keeps being found (and acted on by
    // id) under the name it was renamed away from. The self-serve profile save has always
    // enqueued this; the moderator path did not.
    // 🔴 NEVER LET THE ENQUEUE BREAK THE RENAME. It is a Redis write, and the rename has
    // already committed by the time it runs — a blip would throw here, BEFORE
    // `invalidateSession` below, leaving the account renamed with its old session still live
    // while the moderator sees a 500. Every other side effect in this file is isolated the
    // same way; a stale search document is the smallest of the failures available here.
    await usersSearchIndex
      .queueUpdate([{ id: userId, action: SearchIndexUpdateQueueAction.Update }])
      .catch((error) =>
        logToAxiom({
          type: 'error',
          name: 'force-update-identity-search-index',
          message: (error as Error).message,
        })
      );
  }
  // Not awaited: it reads every owned id, and it never throws.
  if (username !== undefined && username !== previousUsername) void queueOwnedContentUpdate(userId);

  const { invalidateSession } = await import('~/server/auth/session-invalidation');
  await invalidateSession(userId, 'moderation');

  return { updated: true, user };
}

export const updateUserById = async ({
  id,
  data,
  updateSource,
}: {
  id: number;
  data: Prisma.UserUpdateInput;
  updateSource?: string;
}) => {
  if (data.email) {
    const existingData = await dbWrite.user.findFirst({ where: { id }, select: { email: true } });
    // Only a user with NO address on file can set one here, so the guard runs on exactly the writes
    // that survive — an existing address was already vetted when it was set.
    if (existingData?.email) delete data.email;
    else if (typeof data.email === 'string') await assertEmailAllowed(data.email);
    else delete data.email;
  }

  if (
    typeof data.browsingLevel === 'number' &&
    Flags.hasFlag(data.browsingLevel, NsfwLevel.Blocked)
  ) {
    data.browsingLevel = Flags.removeFlag(data.browsingLevel, NsfwLevel.Blocked);
  }

  // The account form sends the username on every save; only a real rename is worth a scan.
  const previousUsername =
    typeof data.username === 'string'
      ? (await dbWrite.user.findUnique({ where: { id }, select: { username: true } }))?.username
      : undefined;

  // The row goes back to clients (profile save, ban); the legacy billing pointer stays server-side.
  const user = await dbWrite.user.update({ where: { id }, data, omit: { subscriptionId: true } });

  // Track user update with optional source context
  let location = 'user.service:updateUserById';
  if (updateSource) location += `:${updateSource}`;
  userUpdateCounter?.inc({ location });
  const renamed = typeof data.username === 'string' && data.username !== previousUsername;
  if (renamed) queueScamScan({ entityType: 'User', entityId: id });

  if (data.username !== undefined || data.deletedAt !== undefined || data.image !== undefined) {
    await deleteBasicDataForUser(id);
  }

  // Not awaited: it reads every owned id, and it never throws.
  if (renamed) void queueOwnedContentUpdate(id);

  if (
    data.showNsfw !== undefined ||
    data.blurNsfw !== undefined ||
    data.browsingLevel !== undefined ||
    data.autoplayGifs !== undefined
  ) {
    await userSettingsCache().bust([id]);
  }

  if (data.email && user.paddleCustomerId) {
    // Update the email in Paddle
    await updatePaddleCustomerEmail({
      customerId: user.paddleCustomerId,
      email: data.email as string,
    });
  }

  return user;
};

export type EngagedModelType = ModelEngagementType | 'Recommended';

/**
 * Per-visible-set engagement membership: given a bounded set of `modelIds`, return which of
 * them the user has engaged with, keyed by engagement type. The additive, index-bounded
 * replacement for `getUserEngagedModels` (whose caller returns a user's ENTIRE engagement
 * history — a whale's 3.75 MB / 482 ms synchronous serialize froze an api-primary pod).
 *
 * Every returned array is a subset of the input `modelIds` (the intersection of the user's
 * engagements ∩ input), so the response is bounded by |modelIds| × (#types) — no cache needed.
 * `Recommended` is derived from resource reviews, filtered to the same input set.
 */
export const getUserEngagedModelsByIds = async ({
  id,
  modelIds,
}: {
  id: number;
  modelIds: number[];
}) => {
  const [engagements, recommendedReviews] = await Promise.all([
    listModelEngagements(kyselyRead, { userId: id, modelIds }),
    // Lazy, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
    import('~/server/services/resourceReview.service').then(({ getResourceReviewsByUserId }) =>
      getResourceReviewsByUserId({ userId: id, recommended: true, modelIds })
    ),
  ]);

  const engagedModels = engagements.reduce<Record<EngagedModelType, number[]>>((acc, model) => {
    const { type, modelId } = model;
    if (!acc[type]) acc[type] = [];
    acc[type].push(modelId);
    return acc;
  }, {} as Record<EngagedModelType, number[]>);
  engagedModels.Recommended = recommendedReviews.map((r) => r.modelId).filter(isDefined);

  return engagedModels;
};

export async function getUserEngagedModelVersions({
  userId,
  modelVersionIds,
}: {
  userId: number;
  modelVersionIds: number | number[];
}) {
  const versionIds = Array.isArray(modelVersionIds) ? modelVersionIds : [modelVersionIds];

  return readModelVersionEngagementsViaKysely(kyselyRead, {
    userId,
    modelVersionIds: versionIds,
  });
}

export async function getUserDownloadedModelVersions({
  userId,
  modelVersionIds,
}: {
  userId: number;
  modelVersionIds?: number | number[];
}) {
  const versionIds = modelVersionIds
    ? Array.isArray(modelVersionIds)
      ? modelVersionIds
      : [modelVersionIds]
    : null;

  // Fetch cached downloads and user settings in parallel
  const [cached, { hideDownloadsSince }] = await Promise.all([
    userDownloadsCache.fetch([userId]),
    getUserSettings(userId),
  ]);

  let downloads = cached[userId]?.downloads ?? [];

  // Filter by hideDownloadsSince if set
  if (hideDownloadsSince) {
    downloads = downloads.filter((d) => d.lastDownloaded > hideDownloadsSince);
  }

  // Filter by requested modelVersionIds if provided
  if (versionIds && versionIds.length > 0) {
    const versionIdSet = new Set(versionIds);
    downloads = downloads.filter((d) => versionIdSet.has(d.modelVersionId));
  }

  return downloads.map((d) => ({ modelVersionId: d.modelVersionId }));
}

// With `user-downloads-dedicated-clickhouse` on, a bust holds the user back for this many seconds,
// including a user with no cache entry yet (`markAbsent`). It must outlast the replica's write lag;
// every bust restarts the window. Flag off: the cache's own bust, as before.
const USER_DOWNLOADS_DEDICATED_BUST_WINDOW_SECONDS = 180;

export async function bustUserDownloadsCache(userId: number) {
  if (readsDedicatedDownloadsClickhouse('user-downloads', clickhouseDownloads !== undefined)) {
    await userDownloadsCache.bust([userId], {
      debounceTime: USER_DOWNLOADS_DEDICATED_BUST_WINDOW_SECONDS,
      markAbsent: true,
    });
    return;
  }
  await userDownloadsCache.bust([userId]);
}

export const getUserEngagedModelByModelId = ({
  userId,
  modelId,
}: {
  userId: number;
  modelId: number;
}) => {
  return dbRead.modelEngagement.findUnique({ where: { userId_modelId: { userId, modelId } } });
};

/**
 * Creators with an id above `cursor`, in id order. Paging the model owners first keeps every page a
 * short `Model_userId` range scan; ordering `User` by id instead walks every user who owns no model.
 */
export const getCreatorsByCursor = async ({
  cursor,
  limit,
  query,
}: {
  cursor: number;
  limit: number;
  query?: string;
}) => {
  const owners = await dbRead.model.groupBy({
    by: ['userId'],
    where: {
      userId: { gt: cursor },
      user: { deletedAt: null, username: query ? { contains: query } : undefined },
    },
    orderBy: { userId: 'asc' },
    take: limit + 1,
  });
  const { items: page, nextCursor } = takeIdCursorPage(
    owners.map(({ userId }) => ({ id: userId })),
    limit
  );
  const ids = page.map(({ id }) => id);

  const [users, modelCounts] = await Promise.all([
    dbRead.user.findMany({
      where: { id: { in: ids } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        username: true,
        profilePicture: { select: { url: true, nsfwLevel: true, type: true } },
      },
    }),
    // Not a relation `_count`: Prisma groups every published model on the site to answer it.
    dbRead.model.groupBy({
      by: ['userId'],
      where: { userId: { in: ids }, status: 'Published' },
      _count: { _all: true },
    }),
  ]);
  const modelCountById = new Map(modelCounts.map((x) => [x.userId, x._count._all]));

  return {
    items: users.map((user) => ({ ...user, _count: { models: modelCountById.get(user.id) ?? 0 } })),
    nextCursor,
  };
};

export const getCreators = async <TSelect extends Prisma.UserSelect>({
  query,
  take,
  skip,
  select,
  orderBy,
  excludeIds = [],
  count = false,
}: {
  select: TSelect;
  query?: string;
  take?: number;
  skip?: number;
  count?: boolean;
  orderBy?: Prisma.UserFindManyArgs['orderBy'];
  excludeIds?: number[];
}) => {
  const where: Prisma.UserWhereInput = {
    username: query ? { contains: query } : undefined,
    models: { some: {} },
    id: excludeIds.length ? { notIn: excludeIds } : undefined,
    deletedAt: null,
  };
  // On the username-search (query) path we replace the exact COUNT with a take+1
  // "hasMore" probe (see the comment in the `count` block below): over-fetch one
  // row so we can tell whether another page exists without running an aggregate.
  const useHasMore = count && !!query && take != null;
  const items = await dbRead.user.findMany({
    take: useHasMore ? (take as number) + 1 : take,
    skip,
    select,
    where,
    orderBy,
  });

  if (count) {
    // ── Username-search path (query present): DROP the exact COUNT ────────────
    // The search count is pathological. `where.username = { contains: query }`
    // compiles to `username LIKE '%query%'` (a leading wildcard no btree can
    // serve) intersected with `models: { some: {} }`. Both sides are
    // non-selective (~90k model-owners, tens-of-thousands of `%q%` matches) with
    // a tiny intersection, so the planner scans the whole ~900k-row Model table →
    // HashAggregate to ~90k distinct owners → nested-loop into User applying the
    // LIKE as a filter: ~800ms–1.4s on EVERY keystroke-driven request, dominating
    // this endpoint's DB latency (~53,000s of replica CPU / 37d in prod). It is
    // also uncacheable: `query` is user-controlled on a public endpoint with no
    // `.max()` in its zod schema, so per-query cache keys are an unbounded
    // keyspace-growth vector.
    //
    // So on the query path we return a `hasMore` boolean derived from the take+1
    // over-fetch instead of a count. The controller maps this to pagination
    // metadata (totalItems/totalPages become monotonic lower-bounds that are
    // exact on the final page; `hasMore` is the authoritative next-page signal
    // and the REST nextPage/prevPage links keep working). The no-query BROWSE
    // path below keeps its cached exact count unchanged.
    if (query) {
      const hasMore = take != null && items.length > (take as number);
      return { items: hasMore ? items.slice(0, take as number) : items, hasMore };
    }
    // ── No-query browse path (unchanged): cached exact count ──────────────────
    // The browse count scans the whole ~900k-row Model table (index-only scan on
    // Model_userId → HashAggregate distinct userIds → nested-loop to User,
    // ~1174ms in EXPLAIN ANALYZE). It's a slowly-moving aggregate, so cache it: a
    // few-minutes-stale totalItems/totalPages is harmless. Cache unconditionally
    // (no IS_DATAPACKET gate) — the scan is expensive on every cluster. TTL =
    // 10min (CacheTTL.md): cheap-to-refresh, bounds staleness to a sub-page drift
    // on an ~86.5k-creator total.
    // No-query path: key by `excludeIds` only (the only remaining varying part of
    // `where`; models:{some:{}} and deletedAt:null are constant).
    const sortedExcludeIds = [...excludeIds].sort((a, b) => a - b).join(',');
    const cacheKey = `${REDIS_KEYS.CACHES.CREATORS_COUNT}:${sortedExcludeIds}` as const;
    // fetchThroughCache is fail-open on a Redis read/lock ERROR (degrades to the
    // origin fetch). But on lock-retry EXHAUSTION (cold key + concurrent burst) it
    // throws 'Failed to fetch data through cache' — fall back to the inline count
    // there too so this endpoint never 500s from the caching machinery. (A genuine
    // dbRead.user.count DB error still propagates — the fallback re-runs and throws
    // again — which matches pre-cache behavior.)
    const cachedCount = await fetchThroughCache(cacheKey, () => dbRead.user.count({ where }), {
      ttl: CacheTTL.md,
    }).catch((e) => {
      // Only the lock-retry-exhaustion throw falls back to the inline count. Any
      // OTHER throw from the cache helper (e.g. a future key-type/serialization
      // invariant) must surface, not be silently swallowed into a count.
      if (!String((e as Error)?.message).includes('Failed to fetch data through cache')) throw e;
      return dbRead.user.count({ where });
    });
    return { items, count: cachedCount };
  }

  return { items };
};

export const toggleModelEngagement = async ({
  userId,
  modelId,
  type,
  setTo,
}: {
  userId: number;
  modelId: number;
  type: ModelEngagementType;
  setTo?: boolean;
}) => {
  const engagement = await dbWrite.modelEngagement.findUnique({
    where: { userId_modelId: { userId, modelId } },
    select: { type: true },
  });
  setTo ??= engagement?.type === type ? false : true;

  // Every write is scoped by the `type` the row was READ as, never by the PK alone.
  // `ModelEngagement` holds one row per (user, model) carrying one of
  // Favorite | Hide | Mute | Notify, and the four have no precedence order, so the
  // only guard available is the type this call observed — a writer replaces what it
  // saw or nothing. Unqualified, a Hide arriving here landed on whatever another
  // writer had just established and reported success.
  if (engagement) {
    if (!setTo && engagement.type === type) {
      await dbWrite.modelEngagement.deleteMany({ where: { userId, modelId, type } });
      if (type === 'Hide') await HiddenModels.refreshCache({ userId });
      return false;
    } else if (setTo && engagement.type !== type) {
      const { count } = await dbWrite.modelEngagement.updateMany({
        where: { userId, modelId, type: engagement.type },
        data: { type, createdAt: new Date() },
      });
      // `HiddenModels` is keyed on `type = 'Hide'`, so a conversion in EITHER
      // direction changes the hidden set. Nothing refreshed it here before, leaving
      // a model hidden after the user converted the row to Notify.
      if (count && (type === 'Hide' || engagement.type === 'Hide'))
        await HiddenModels.refreshCache({ userId });
      // Zero rows means a concurrent writer replaced the row we read; it does not
      // carry `type`, and saying otherwise is a claim the caller acts on.
      return count > 0;
    }
    return true; // no change
  } else if (setTo === false) return false;

  await dbWrite.modelEngagement.create({ data: { type, modelId, userId } }).catch((error) => {
    // Toggle racing itself: both calls saw no engagement and both create, so the
    // loser hits the (userId, modelId) unique constraint (P2002). The engagement
    // now exists — a toggle is idempotent, so treat it as success (still run the
    // Hide cache-refresh + return true) instead of bubbling a 500.
    if (!isPrismaUniqueViolation(error)) throw error;
  });
  if (type === 'Hide') await HiddenModels.refreshCache({ userId });
  return true;
};

export const toggleModelNotify = async ({ userId, modelId }: { userId: number; modelId: number }) =>
  toggleModelEngagement({ userId, modelId, type: 'Notify' });

export const toggleFollowUser = async ({
  userId,
  targetUserId,
}: {
  userId: number;
  targetUserId: number;
}) => {
  const engagement = await dbWrite.userEngagement.findUnique({
    where: { userId_targetUserId: { targetUserId, userId } },
    select: { type: true },
  });

  // The block lives on the reverse pair, so the row read above never shows it.
  // Only the branches that can establish a follow are gated; unfollowing stays allowed.
  if (!engagement || engagement.type === 'Hide') {
    const blocked = await amIBlockedByUser({ userId, targetUserId, confirmOnPrimary: true });
    if (blocked) throw throwBadRequestError('You cannot follow a user that has blocked you');
  }
  // A block committing between that check and our write clears the reverse Follow
  // before ours exists, so check again once it does: each side writes, then reads.
  const lostToBlock = async () => {
    const block = await dbWrite.userEngagement.findFirst({
      where: { userId: targetUserId, targetUserId: userId, type: UserEngagementType.Block },
      select: { userId: true },
    });
    if (!block) return false;
    await clearUserEngagement({ userId, targetUserId, type: UserEngagementType.Follow });
    await setUserFollowCached({ userId, targetUserId, following: false });
    return true;
  };

  // Every write below is scoped by `type`. The row read a moment ago may already
  // be a different type — a block applied from another tab, say — and an
  // unqualified `delete`/`update` on the PK would take that block with it while
  // reporting success.
  if (engagement) {
    if (engagement.type === 'Follow') {
      await clearUserEngagement({ userId, targetUserId, type: UserEngagementType.Follow });
      await setUserFollowCached({ userId, targetUserId, following: false });
      return false;
    } else if (engagement.type === 'Hide') {
      const { count } = await dbWrite.userEngagement.updateMany({
        where: { userId, targetUserId, type: UserEngagementType.Hide },
        // createdAt is read as the follow time (listRecentFollows); keeping the Hide's would age the follow.
        data: { type: UserEngagementType.Follow, createdAt: new Date() },
      });
      // Matching nothing does NOT mean "not following". The Hide this call read is
      // gone, and one of the things that can hold the pair instead is a Follow — a
      // second concurrent toggle that won this same `updateMany`. Asserting `false`
      // there writes a WRONG entry that stands for the rest of the day-long TTL,
      // where the refetch merely costs.
      const followed = count > 0 && !(await lostToBlock());
      if (followed) await setUserFollowCached({ userId, targetUserId, following: true });
      else if (!count) await userFollowsCache.refresh(userId);
      // This branch REMOVES a Hide, and `HiddenUsers` is keyed on `type = 'Hide'`.
      // Without this the target stays hidden from the feed of the user who just
      // followed them, until the hash TTL expires.
      await HiddenUsers.refreshCache({ userId });
      // Zero rows means the Hide is gone — replaced by a Block, most likely — so
      // no follow was established and saying otherwise would be a lie the caller
      // acts on (reward, notification, tracking event).
      return followed;
    }

    return false;
  }

  const ret = await dbWrite.userEngagement
    .create({
      data: { type: 'Follow', targetUserId, userId },
      select: { user: { select: { username: true } } },
    })
    .catch((error) => {
      // Something took the (userId, targetUserId) PK between the read and the
      // insert. Which type it is decides the answer, so read it back below rather
      // than bubble a 500.
      if (!isPrismaUniqueViolation(error)) throw error;
      return null;
    });

  if (!ret) {
    const winner = await dbWrite.userEngagement.findUnique({
      where: { userId_targetUserId: { userId, targetUserId } },
      select: { type: true },
    });
    // Usually the toggle racing itself, and the winner already sent the
    // follow-notification (deduped by `key`) — but the row can equally be a Block,
    // which outranks a Follow. Returning true there tells the user they follow
    // someone they do not, and pays a follow reward for it.
    const followed = winner?.type === UserEngagementType.Follow;
    await setUserFollowCached({ userId, targetUserId, following: followed });
    return followed;
  }

  if (await lostToBlock()) return false;
  await setUserFollowCached({ userId, targetUserId, following: true });

  {
    const details: NotifDetailsFollowedBy = {
      username: ret.user.username,
      userId,
    };
    await createNotification({
      category: NotificationCategory.Update,
      type: 'followed-by',
      userId: targetUserId,
      key: `followed-by:${userId}:${targetUserId}`,
      details,
    });
  }

  return true;
};

export const getUserList = async ({ username, type, limit, page }: GetUserListSchema) => {
  const user = await getUserByUsername({ username, select: { id: true } });
  if (!user) throw throwNotFoundError(`No user with username ${username}`);

  const { take = DEFAULT_PAGE_SIZE, skip = 0 } = getPagination(limit, page);
  const filteredUsers = [-1, user.id]; // Exclude civitai user and the user themselves

  if (type === 'blocked') {
    // For blocked users, we need to use the cache since it's stored differently
    const allBlocked = await BlockedUsers.getCached({ userId: user.id });
    const paginatedIds = allBlocked.slice(skip, skip + take);

    // Fetch user details for the paginated blocked users
    const items =
      paginatedIds.length > 0
        ? await dbRead.user.findMany({
            where: { id: { in: paginatedIds.map((u) => u.id) } },
            select: simpleUserSelect,
          })
        : [];

    return getPagingData({ items, count: allBlocked.length }, limit, page);
  }

  // For all other types, use userEngagement table with transaction
  const isFollowing = type === 'following';
  const isHidden = type === 'hidden';

  if (isFollowing || isHidden) {
    const whereClause = {
      userId: user.id,
      type: isHidden ? UserEngagementType.Hide : UserEngagementType.Follow,
      targetUserId: { notIn: filteredUsers },
    };

    const [items, count] = await dbRead.$transaction([
      dbRead.userEngagement.findMany({
        where: whereClause,
        select: { targetUser: { select: simpleUserSelect } },
        skip,
        take,
        orderBy: { createdAt: 'desc' },
      }),
      dbRead.userEngagement.count({ where: whereClause }),
    ]);

    const users = items.map((item) => item.targetUser);
    return getPagingData({ items: users, count }, limit, page);
  } else {
    // For followers
    const whereClause = {
      targetUserId: user.id,
      type: UserEngagementType.Follow,
      userId: { notIn: filteredUsers },
    };

    const [items, count] = await dbRead.$transaction([
      dbRead.userEngagement.findMany({
        where: whereClause,
        select: { user: { select: simpleUserSelect } },
        skip,
        take,
        orderBy: { createdAt: 'desc' },
      }),
      dbRead.userEngagement.count({ where: whereClause }),
    ]);

    const users = items.map((item) => item.user);
    return getPagingData({ items: users, count }, limit, page);
  }
};

type DeletedVersionRow = { id: number };

/** Busts the caches of the versions `deleteUser` deleted. Chunked: an account can have thousands. */
async function dropDeletedVersionCaches(versionIds: number[]) {
  // Imported here, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
  const { bustMvCache } = await import('~/server/services/model-version.service');
  for (const ids of chunkIds(versionIds, DELETED_MODEL_CACHE_CHUNK)) {
    await preventReplicationLagBatch('modelVersion', ids);
    // No owner: the orchestrator's copy is dropped for every caller, not one user.
    await bustMvCache(ids);
  }
}

async function dropDeletedModelCaches(userId: number) {
  const models = await dbWrite.model.findMany({ where: { userId }, select: { id: true } });
  await dropDeletedModelIdCaches(models.map((m) => m.id));
}

/** The caches and search entries of models already set to Deleted. */
export async function dropDeletedModelIdCaches(modelIds: number[]) {
  for (const ids of chunkIds(modelIds, DELETED_MODEL_CACHE_CHUNK)) {
    await preventReplicationLagBatch('model', ids);
    await dataForModelsCache.refresh(ids);
    await modelsSearchIndex.queueUpdate(
      ids.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Delete }))
    );
  }
}
const DELETED_MODEL_CACHE_CHUNK = 500;
const VOTE_ERASE_TIMEOUT_MS = 3_000;

export const MEMORIALIZED_SCRUB_REFUSAL = 'account scrub refused: memorialized';

/** Fails the account scrub's transaction when the account is memorialized; locks its row first. */
export function memorialScrubGuardSql(userId: number): Prisma.Sql {
  if (!Number.isSafeInteger(userId) || userId <= 0)
    throw new Error(`Refusing to build an account scrub guard for user id ${String(userId)}`);
  return Prisma.raw(`DO $guard$
BEGIN
  PERFORM 1 FROM "User" WHERE id = ${userId} FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "User" WHERE id = ${userId} AND (flags & ${UserFlag.Memorialized}) <> 0) THEN
    RAISE EXCEPTION '${MEMORIALIZED_SCRUB_REFUSAL}';
  END IF;
END
$guard$`);
}

/** `deleteUser`'s sleeping-app step; imported lazily so the account path loads no S3 client. */
async function deleteSleepingAppsOfDeletedAccount(userId: number) {
  const [{ deleteSleepingAppsForAccount }, { hibernationRepo }, { isMissingTableError }, s3] =
    await Promise.all([
      import('~/server/services/app-hibernation/app-hibernation.service'),
      import('~/server/services/app-hibernation/hibernation.repo'),
      import('~/server/services/blocks/app-access.service'),
      import('~/utils/app-archive-s3'),
    ]);
  const config = s3.archiveStoreConfig();
  return deleteSleepingAppsForAccount(userId, {
    repo: hibernationRepo,
    store: config ? s3.createArchiveStore(config) : null,
    isMissingTable: isMissingTableError,
  });
}

export const deleteUser = async ({
  id,
  username,
  removeModels,
  removeImages,
  removeAppData,
  actorId,
  archive = async (snapshot) =>
    (await import('~/server/services/csam.service-new')).archiveUserProfile(snapshot),
}: DeleteUserInput & {
  /** Who is deleting: a moderator, or the account itself (`id`) for a self-delete. */
  actorId: number;
  /** Server-only: stores the profile and links before they are deleted. */
  archive?: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
}) => {
  if (isFeedbackCaptureOwner(id)) throw throwBadRequestError(FEEDBACK_CAPTURE_OWNER_REFUSAL);
  // The placeholder owner (-1) and other system accounts are never deleted.
  if (!Number.isSafeInteger(id) || id <= 0) throw throwBadRequestError('Invalid user id');
  const user = await dbWrite.user.findFirst({
    where: { username, id },
    select: { id: true, meta: true, flags: true },
  });
  if (!user) throw throwNotFoundError('Could not find user');
  assertNotMemorialized(user);
  // Archived first for a user a report names; a failed archive deletes nothing.
  await archiveProfileBeforeModeratorChange({
    userId: user.id,
    actorId,
    fields: [...PROFILE_CLEAR_FIELDS, 'links'],
    archive,
  });
  // Deal uploads go only when the rest of their content does, and only with retention on.
  const removeDealUploads =
    imageRemovalMode(removeImages) === 'immediate' &&
    (await isFlipt(FLIPT_FEATURE_FLAGS.SERVICE_DEAL_FILE_RETENTION));

  const modelData: Prisma.ModelUpdateManyArgs['data'] = removeModels
    ? { deletedAt: new Date(), status: 'Deleted' }
    : { userId: -1 };

  const meta = {
    ...((user.meta ?? {}) as UserMeta),
    imageRemoval: imageRemovalMode(removeImages),
    // Committed with the deletion below and acted on by the `remove-deleted-account-app-data`
    // job, never inline: a wipe walks every app the account has data in. Rewritten on every
    // deletion, so a re-deletion without the box does not inherit an earlier request.
    appDataRemoval: removeAppData ? ('requested' as const) : undefined,
    tokenRevocation: undefined,
  };

  const result = await dbWrite
    .$transaction([
      // Locks the row and refuses an account memorialized after the check above.
      dbWrite.$executeRaw(memorialScrubGuardSql(user.id)),
      ...(removeDealUploads ? [dbWrite.$executeRaw(markUserDealUploadsRemovedSql(user.id))] : []),
      ...(removeModels
        ? []
        : [
            dbWrite.$executeRaw(recordCurrentModelOwnersSql(Prisma.sql`m."userId" = ${user.id}`)),
            dbWrite.$executeRaw(
              recordModelOwnershipSql({
                where: Prisma.sql`m."userId" = ${user.id}`,
                userId: -1,
                reason: 'account-delete',
              })
            ),
          ]),
      dbWrite.model.updateMany({ where: { userId: user.id }, data: modelData }),
      ...(removeModels ? [deleteModel3DsOfUserQuery({ userId: user.id, actorId })] : []),
      dbWrite.account.deleteMany({ where: { userId: user.id } }),
      dbWrite.session.deleteMany({ where: { userId: user.id } }),
      // Two OR elements, not one carrying two fields — that is a single ANDed
      // predicate (`userId = X AND targetUserId = X`), which matches only a
      // self-engagement row and so deleted nothing. `deleteUser` soft-deletes the User
      // row, so no FK cascade covers for it: every follow and hide of a deleted account
      // survived and kept being counted by `getUserList`.
      //
      // Blocks are EXEMPT, in both directions. This delete is reversible — `restoreUser`
      // brings the account back and restores nothing here — so clearing a Block would
      // silently switch off a safety control that someone else set, with no event
      // telling them. A Follow or a Hide is list noise; a Block is not.
      dbWrite.userEngagement.deleteMany({
        where: {
          OR: [{ userId: user.id }, { targetUserId: user.id }],
          type: { not: UserEngagementType.Block },
        },
      }),
      // deleteMany, not delete: most accounts have no row here, and `delete` throws on a
      // miss. The FK cascade never fires for either of these because this is a SOFT delete.
      dbWrite.userProfile.deleteMany({ where: { userId: user.id } }),
      dbWrite.userLink.deleteMany({ where: { userId: user.id } }),
      // "subscriptionId" is a second pointer to the billing record (subscription -> customer ->
      // charges) that outlives paddleCustomerId. The Stripe customer id is deliberately kept: see
      // the webhook test in delete-user-pii-scrub.test.ts.
      dbWrite.user.update({
        where: { id: user.id },
        data: {
          deletedAt: new Date(),
          email: null,
          username: null,
          name: null,
          paddleCustomerId: null,
          image: null,
          profilePictureId: null,
          subscriptionId: null,
          meta,
        },
      }),
      // Last, so it can be taken off the result below. The status `deleteModelById` writes on the
      // versions of a model it deletes; the version rows and their files stay.
      ...(removeModels
        ? [
            dbWrite.$queryRaw<DeletedVersionRow[]>`
              UPDATE "ModelVersion" mv
              SET status = 'Deleted'::"ModelStatus", "updatedAt" = now()
              FROM "Model" m
              WHERE m.id = mv."modelId"
                AND m."userId" = ${user.id}
                AND mv.status IN ('Published'::"ModelStatus", 'Scheduled'::"ModelStatus")
              RETURNING mv.id
            `,
          ]
        : []),
    ])
    .catch(async (e) => {
      if (!(e instanceof Error) || !e.message.includes(MEMORIALIZED_SCRUB_REFUSAL)) throw e;
      const [now] = await dbWrite.$queryRaw<{ flags: number }[]>`
        SELECT flags FROM "User" WHERE id = ${user.id}
      `;
      if (now) assertNotMemorialized(now);
      throw e;
    });
  const deletedVersions = removeModels ? (result.pop() as DeletedVersionRow[]) : [];

  userUpdateCounter?.inc({ location: 'user.service:deleteUser' });
  void syncOwnerEventHats(user.id);
  void syncEventRosterMember(user.id);

  // The account is deleted from here on. A failing step must not skip a later one (a skipped
  // cancel keeps billing a user who can no longer log in to stop it), and must not surface as
  // an error: the user would read a completed deletion as a failed one and retry.
  const runStep = async (step: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      logToAxiom({
        name: step,
        type: 'error',
        source: 'deleteUser',
        userId: user.id,
        message: (error as Error)?.message,
      });
    }
  };

  await runStep('invalidate-session', () => invalidateSession(id, 'moderation'));
  await runStep('revoke-user-tokens', () => revokeUserTokens(user.id));
  // Bounded as a whole: the call's own timeout leaves out minting its token. What this misses, the
  // `erase-votes-of-deleted-accounts` job asks for.
  await runStep('erase-feature-page-votes', async () => {
    const { eraseFeaturePageVotes, isFeaturePagesSignerConfigured } = await import(
      '~/server/services/feature-pages.service'
    );
    if (!isFeaturePagesSignerConfigured()) return;
    await withTimeoutFallback(
      eraseFeaturePageVotes(user.id, { timeoutMs: VOTE_ERASE_TIMEOUT_MS }),
      VOTE_ERASE_TIMEOUT_MS,
      null
    );
  });
  if (removeModels && actorId === user.id) {
    await runStep('log-self-deleted-weights-locked', async () => {
      const locked = await dbWrite.$queryRaw<{ modelId: number; versionId: number }[]>`
        SELECT mv."modelId", mv.id AS "versionId"
        FROM "ModelVersion" mv
        JOIN "Model" m ON m.id = mv."modelId"
        WHERE m."userId" = ${user.id} AND (mv.flags & ${ModelVersionFlag.WeightsLocked}) <> 0
      `;
      if (!locked.length) return;
      logToAxiom({
        name: 'self-deleted-weights-locked',
        type: 'info',
        source: 'deleteUser',
        count: locked.length,
        modelIds: [...new Set(locked.map((r) => r.modelId))],
        versionIds: locked.map((r) => r.versionId),
      });
    });
  }
  // A restored account must not get its run authorizations back (restoreUser revokes them again).
  await runStep('revoke-runner-authorizations', () =>
    revokeRunnerAuthorizations(kyselyWrite, { userId: user.id, clientId: null, reason: 'deleted' })
  );
  await runStep('story-spark-points', () => onStorySparkPostsHidden({ authorId: user.id }));
  await runStep('cancel-stripe-subscription', () =>
    cancelSubscription({ userId: user.id, removeRecord: true })
  );

  // The engagement rows are gone for real now, so the deleted user's own follow set
  // has to go with them. Their FOLLOWERS' caches are deliberately left to expire on
  // their own TTL — a popular account has six figures of them, and what each holds
  // is an id whose content this same call has already removed.
  await runStep('bust-follows-cache', () => userFollowsCache.bust(user.id));
  await runStep('search-index-delete', () =>
    usersSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }])
  );
  await runStep('delete-basic-data', () => deleteBasicDataForUser(id));
  await runStep('delete-sleeping-apps', () => deleteSleepingAppsOfDeletedAccount(user.id));
  // App Assistant's chat ↔ app links go with the account (the FK cascade never fires on this soft
  // delete).
  await runStep('delete-app-assistant-links', async () => {
    const [{ deleteSessionLinksOfAccount }, { isMissingTableError }] = await Promise.all([
      import('~/server/services/app-assistant/session-tracing.service'),
      import('~/server/services/blocks/app-access.service'),
    ]);
    await deleteSessionLinksOfAccount(user.id, {
      db: dbWrite,
      isMissingTable: isMissingTableError,
    });
  });
  // App Assistant session traces (frozen chat transcripts, then trace rows) go with the account, on
  // their own: the link rows above never wait on this. What this cannot finish, the hourly
  // `sweep-app-assistant-traces` job retries.
  await runStep('delete-app-assistant-traces', async () => {
    const [{ deleteAssistantTracesOfAccount, liveTraceDeletionDeps }, { isMissingTableError }] =
      await Promise.all([
        import('~/server/services/app-assistant/submission-trace.service'),
        import('~/server/services/blocks/app-access.service'),
      ]);
    await deleteAssistantTracesOfAccount(user.id, await liveTraceDeletionDeps(isMissingTableError));
  });
  await runStep('refresh-profile-picture', () => refreshProfilePicturesForUsers([user.id]));
  await runStep('close-pending-restrictions', () =>
    closeGenerationRestrictionsOfDeletedAccount(user.id)
  );

  if (removeModels) {
    await runStep('deleted-version-caches', () =>
      dropDeletedVersionCaches(deletedVersions.map((v) => v.id))
    );
    await runStep('deleted-model-caches', () => dropDeletedModelCaches(user.id));
  }

  // Last: when a Paddle subscription row exists this calls Paddle, whose client has no timeout.
  await runStep('cancel-paddle-subscription', () => cancelSubscriptionPlan({ userId: user.id }));

  return result;
};

export async function setLeaderboardEligibility({ id, setTo }: { id: number; setTo: boolean }) {
  await dbWrite.$executeRawUnsafe(`
    UPDATE "User"
    SET "excludeFromLeaderboards" = ${setTo}
    WHERE id = ${id}
  `);
  userUpdateCounter?.inc({ location: 'user.service:setLeaderboardEligibility' });
}

// Sets or clears the one bit in place, so a concurrent write to another flag is never lost. Lifting it
// also drops the exclusion start, so a later exclusion is whole-season unless a start is set again.
export async function setEventPointsExclusion({ id, setTo }: { id: number; setTo: boolean }) {
  const bit = UserFlag.ExcludeFromEventPoints;
  await dbWrite.$executeRaw`
    UPDATE "User"
    SET flags = CASE WHEN ${setTo} THEN flags | ${bit}::int ELSE flags & ~${bit}::int END,
      meta = CASE
        -- A moderator's own exclusion on a memorialized account: reversing the memorial must keep it.
        WHEN ${setTo} AND jsonb_typeof(meta) = 'object' AND meta ? 'memorial'
          THEN jsonb_set(meta, '{memorial,setEventExclusion}', 'false'::jsonb)
        WHEN ${setTo} THEN meta
        ELSE meta - ${EVENT_POINTS_EXCLUDED_FROM_META_KEY}::text
      END
    WHERE id = ${id}
  `;
  userUpdateCounter?.inc({ location: 'user.service:setEventPointsExclusion' });
  void syncOwnerEventHats(id);
  void syncEventRosterMember(id);
}

/**
 * Restore a soft-deleted user account (the inverse of deleteUser).
 *
 * deleteUser scrubs username, email, name, paddleCustomerId, subscriptionId, image,
 * profilePictureId from the User row and sets deletedAt. subscriptionId is not restored, and
 * do NOT read that as "the subscription is gone": the cancels below run through runStep, which
 * swallows, the Paddle one never deletes the CustomerSubscription row, and the Stripe one only
 * deletes it for an active/past_due/trialing row. 6,816 soft-deleted accounts hold a surviving
 * row today, 96 of them still live (prod, 2026-09-21). Check the billing record independently. It also hard-deletes Account / Session / UserProfile / UserLink
 * rows and every
 * UserEngagement row the account appears in EXCEPT Blocks — those survive precisely so
 * a restore cannot leave someone unblocked without telling them — and reassigns
 * the user's Models to userId = -1.
 * We can only restore what survives the deletion: the User row's scrubbed fields (caller
 * supplies them) and the orphaned Model ownership (via ClickHouse audit).
 *
 * Images depend on the removal the user chose (`meta.imageRemoval`):
 * - `immediate` — remove-deleted-user-images hard-deletes them, S3 objects included, as it
 *   reaches the account. Whatever it already took is gone; the rest survive from here on.
 * - `grace` — that job hides them instead and arms a 7-day purge. This function reverses both,
 *   so restoring inside the window brings the images back.
 * Posts are hard-deleted on the immediate path only and are not recoverable.
 *
 * UserProfile and UserLink rows are unrecoverable too, so a restored account comes back with an
 * empty profile. Nothing restores name.
 *
 * Account (OAuth links) and Session rows are unrecoverable; the user signs in fresh post-restore
 * (email magic-link or OAuth) which creates new rows.
 */
export const restoreUser = async ({ id, username, email, restoreModels }: RestoreUserInput) => {
  const user = await dbWrite.user.findFirst({
    where: { id },
    select: { id: true, deletedAt: true, bannedAt: true, meta: true },
  });
  if (!user) throw throwNotFoundError(`No user with id ${id}`);
  if (!user.deletedAt) throw throwBadRequestError(`User ${id} is not deleted; nothing to restore`);
  // Restoring re-shows the account's images; a banned account's must stay hidden.
  if (user.bannedAt)
    throw throwBadRequestError(`User ${id} is banned; unban the account before restoring it`);
  const isShared = id === getModerationAccountId();
  if (!isShared && resemblesReservedModerationUsername(username))
    throw throwBadRequestError('This username is reserved.');
  if (isShared && !isReservedModerationUsername(username))
    throw throwBadRequestError('The shared moderation account keeps its reserved username.');

  // A ban, a second restore or a new deletion since the read above: the guarded write matches no row.
  const refuseIfBannedMeanwhile = (error: unknown): never => {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025')
      throw throwBadRequestError(
        `User ${id} was banned, restored or deleted again meanwhile; reload it before restoring`
      );
    throw error;
  };

  // Run authorizations stay revoked across a restore. Deletion revokes them, but only best-effort, so
  // revoke again here and refuse the restore if that fails (it is re-runnable). An environment without
  // the runner tables has none to revoke.
  const { isMissingTableError } = await import('~/server/services/blocks/missing-table-error');
  try {
    await revokeRunnerAuthorizations(kyselyWrite, {
      userId: id,
      clientId: null,
      reason: 'deleted',
    });
  } catch (error) {
    if (!isMissingTableError(error))
      throwInternalServerError(
        new Error(
          `Could not revoke the recipe runner authorizations of user ${id}; retry the restore`
        )
      );
  }

  // Make sure the username and email aren't claimed by some other user since the closure.
  const conflict = await dbWrite.user.findFirst({
    where: { id: { not: id }, OR: [{ username }, { email }] },
    select: { id: true, username: true, email: true },
  });
  if (conflict) {
    throw throwBadRequestError(
      `Cannot restore: username or email is already in use by user ${conflict.id}`
    );
  }

  // The models the account created, for those with no recorded owner but the placeholder (ClickHouse
  // lives outside Postgres, so read up front). A Create event's actor is the model's creator; every
  // other event's actor may be a moderator. A model transferred since was not this account's when it
  // went to the placeholder, and the event does not say to whom it went, so it is left out.
  let createdIds: number[] = [];
  if (restoreModels) {
    const createdRows =
      (await clickhouse?.$query<{ modelId: number }>(`
        SELECT DISTINCT modelId
        FROM modelEvents
        WHERE userId = ${id} AND type = 'Create'
      `)) ?? [];
    const created = createdRows.map((r) => Number(r.modelId)).filter(Number.isInteger);
    const transferred = new Set<number>();
    for (const ids of chunkIds(created, 5000)) {
      const rows =
        (await clickhouse?.$query<{ modelId: number }>(`
          SELECT DISTINCT modelId
          FROM modelEvents
          WHERE type = 'Transfer' AND modelId IN (${ids.join(',')})
        `)) ?? [];
      for (const r of rows) transferred.add(Number(r.modelId));
    }
    createdIds = created.filter((modelId) => !transferred.has(modelId));
  }

  // The orphaned models to reclaim. The reclaim itself commits with the restore below, in one batch
  // (each a single statement, so no interactive transaction holds locks across the set): a ban or a
  // second restore landing in between refuses both, and a failure leaves the account deleted and
  // the restore re-runnable.
  //
  // The deletion path (removeModels:false) sets Model.userId = -1 without touching status/deletedAt,
  // so only those orphans are reclaimed, and only those whose last recorded owner before the
  // placeholder is this account. Models deleted via removeModels:true keep their userId and get
  // status='Deleted' instead — they are intentionally NOT restored here.
  let restoredModelIds: number[] = [];
  if (restoreModels) {
    const orphans = await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT m.id
      FROM "Model" m
      WHERE m."userId" = -1
        AND m.id IN (
          SELECT o."modelId" FROM "ModelOwnership" o WHERE o."userId" = ${id}
          UNION
          SELECT unnest(${createdIds}::int[])
        )
        AND COALESCE(
          (
            SELECT o."userId" FROM "ModelOwnership" o
            WHERE o."modelId" = m.id AND o."userId" <> -1
            ORDER BY o.id DESC
            LIMIT 1
          ),
          CASE WHEN m.id = ANY(${createdIds}::int[]) THEN ${id}::int END
        ) = ${id}
      ORDER BY m.id
    `;
    restoredModelIds = orphans.map((m) => m.id);
  }

  // The scrub's retry state goes with the deletion it belonged to. Left behind, a re-deleted
  // account would inherit its old attempt count, so its first failure would already be backed off
  // for hours and it would alert as stuck long before it is.
  // An app-data removal the job has not reached yet is withdrawn with the deletion it belonged to.
  const {
    imageRemoval: _removalChoice,
    gdprStripeScrub: _scrubState,
    appDataRemoval: _appDataRemoval,
    ...meta
  } = (user.meta ?? {}) as UserMeta;

  // Deliberately NOT domain-guarded, same exempt class as `forceUpdateUserIdentity`: this is a
  // moderator putting back the address a closed account already had, and re-judging it against a
  // list that moved since would make some accounts unrestorable.
  // The write re-checks the account as read above, the same deletion and still unbanned, and locks
  // it first: a ban or another restore landing since rolls back all of it, models and purge disarm
  // included.
  const reclaim = restoredModelIds.length
    ? [
        dbWrite.model.updateMany({
          where: { id: { in: restoredModelIds }, userId: -1 },
          data: { userId: id },
        }),
        dbWrite.$executeRaw(
          recordModelOwnershipSql({
            where: Prisma.sql`m.id = ANY(${restoredModelIds}::int[]) AND m."userId" = ${id}`,
            userId: id,
            reason: 'restore',
          })
        ),
      ]
    : [];
  const [, , , lifted, reclaimed] = await dbWrite
    .$transaction([
      dbWrite.user.update({
        where: { id, deletedAt: user.deletedAt, bannedAt: null },
        data: { deletedAt: null, username, email, meta },
      }),
      disarmAccountDeletionImagePurge(id),
      lockAccountDeletionPendingDeletes(id),
      releaseAccountDeletionPendingDeletes(id),
      ...reclaim,
    ])
    .catch(refuseIfBannedMeanwhile);
  const modelsRestored = (reclaimed as Prisma.BatchPayload | undefined)?.count ?? 0;
  await refreshLiftedKeptHides(splitLifted(lifted as LiftedRow[]));
  await forgetGenerationToken(id);

  // The account is restored at this point: a throw would read as a failed restore, and a retry is refused.
  await reopenGenerationRestrictionsOfRestoredAccount(id).catch((error) =>
    logToAxiom({
      name: 'reopen-pending-restrictions',
      type: 'error',
      source: 'restoreUser',
      userId: id,
      message: (error as Error)?.message,
    })
  );

  // Queued after the clear: `restore-user-images` acts only on an account whose `deletedAt`
  // already reads NULL, and the drain job's gates can no longer re-hide what it unblocks.
  const imagesPendingRestore = await countPendingAccountDeletionImageRestores(id);
  if (imagesPendingRestore > 0) await recordPendingImageRestore(id);

  userUpdateCounter?.inc({ location: 'user.service:restoreUser' });
  void syncOwnerEventHats(id);
  void syncEventRosterMember(id);
  await usersSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  // deleteUser refreshes userBasicCache (username/deletedAt/image, 1-day TTL) after scrubbing the
  // row; mirror that here so the restored identity is visible immediately instead of serving the
  // stale "deleted" values until the cache expires.
  await deleteBasicDataForUser(id);
  // The sale badge only counts a sale whose owner owns the model, so while these models sat at
  // userId -1 the cache recorded "no sale" for them, and that marker outlives a short TTL. Best-effort:
  // the restore has committed, so a failed bust is logged rather than failing it.
  try {
    await bustModelSaleCacheForModels(restoredModelIds);
  } catch (error) {
    logToAxiom({
      name: 'restore-user-model-sale-cache',
      type: 'error',
      source: 'restoreUser',
      userId: id,
      message: (error as Error)?.message,
    });
  }

  return {
    id,
    username,
    email,
    modelsRestored,
    modelIds: restoredModelIds,
    imagesPendingRestore,
  };
};

/** `softDeleteUser`'s media block: every image of the user, as CSAM. */
export async function blockUserImagesAsCsam(userId: number) {
  await dbWrite.image.updateMany({ where: { userId }, data: CSAM_IMAGE_BLOCK });
  // Account-wide: the UPDATE above carries no `ingestion` predicate, so it blocked EVERY image this
  // user owns, and the clear and the after-block steps take the block's scope. The clear is part of
  // the block and throws: a grace breadcrumb left on would let an account restore un-block it.
  await clearAccountDeletionImageMarkers({ userId });
  await afterCsamImageBlock({ userId });
}

/** Soft delete will ban the user, unsubscribe the user, and restrict access to the user's models/images  */
export async function softDeleteUser({ id, userId }: { id: number; userId: number }) {
  const user = await dbWrite.user.findFirst({
    where: { id },
    select: { isModerator: true, paddleCustomerId: true },
  });
  if (user?.isModerator) return;

  await toggleBan({
    id,
    reasonCode: BanReasonCode.SexualMinor,
    detailsInternal: 'Banned for CSAM content.',
    isModerator: false,
    userId,
    force: true,
    // Skip toggleBan's Moderated media block; softDeleteUser applies its own
    // CSAM block below. Avoids a redundant double-write and a Moderated->CSAM
    // flip. Not `removeMedia: false`, which a minor-safety ban ignores.
    // Models still unpublish (removeModels defaults on).
    mediaBlockedByCaller: true,
  });

  await blockUserImagesAsCsam(id);
  await refreshProfilePicturesForUsers([id]);
  await refreshOwnModelShowcases(id);

  await usersSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Delete }]);

  // this is slightly duplicated in toggleBan
  if (user?.paddleCustomerId) {
    await cancelAllPaddleSubscriptions({ customerId: user.paddleCustomerId }).catch((error) =>
      logToAxiom({ name: 'cancel-paddle-subscription', type: 'error', message: error.message })
    );
  }
}

export const updateAccountScope = async ({
  providerAccountId,
  provider,
  scope,
}: {
  providerAccountId: string;
  provider: string;
  scope?: string;
}) => {
  if (!scope) return;

  const account = await dbWrite.account.findUnique({
    where: { provider_providerAccountId: { provider, providerAccountId } },
    select: { id: true, scope: true },
  });
  if (account && !!account.scope) {
    const currentScope = account.scope.split(' ');
    const hasNewScope = scope?.split(' ').some((s) => !currentScope.includes(s));
    if (hasNewScope) await dbWrite.account.update({ where: { id: account.id }, data: { scope } });
  }
};

/** The listed ids whose row no longer exists, read on the primary. */
async function goneIds(table: 'Model' | 'Article' | 'Collection' | 'Bounty', ids: number[]) {
  if (!ids.length) return [];
  const left = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM ${Prisma.raw(`"${table}"`)} WHERE id = ANY(${ids}::int[])`;
  const kept = new Set(left.map((r) => r.id));
  return ids.filter((i) => !kept.has(i));
}

/** The listed bounties a wipe kept and hid, read on the primary. */
async function hiddenKeptBounties(ids: number[]) {
  if (!ids.length) return [];
  return dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Bounty" WHERE id = ANY(${ids}::int[]) AND meta ->> 'removedWithOwner' = 'true'`;
}

// With `modelIds` when it could not be read which models went: its versions are only candidates
// to check, never `versionIds` to refund.
type BidRefundFailure =
  | { versionIds: number[]; transactionIds?: string[]; error?: string }
  | { modelIds: number[]; candidateVersionIds: number[]; error: string };

/**
 * Refunds the bids on the models the wipe deleted. Versions are passed by id because a deleted
 * model's row is gone. Never throws: a re-run of the wipe finds no deleted models to refund, so
 * each failure is logged as its own `bid-refund-failed` line (alerted on) with the ids a manual
 * refund needs, or the candidates to check when it could not tell which models went, and returned.
 */
async function refundBidsForRemovedModels(
  models: { id: number; name: string; modelVersions: { id: number }[] }[],
  wipe: { userId: number; actorUserId: number | null }
): Promise<BidRefundFailure[]> {
  return alertBidRefundFailures(await refundEachRemovedModel(models), wipe);
}

/** Logs each failed bid refund of a wipe as its own `bid-refund-failed` line, and returns them. */
function alertBidRefundFailures(
  failures: BidRefundFailure[],
  wipe: { userId: number; actorUserId: number | null }
): BidRefundFailure[] {
  for (const failure of failures)
    logToAxiom({
      name: 'bid-refund-failed',
      type: 'error',
      message:
        'modelIds' in failure
          ? 'A content wipe could not tell which models it removed; refund only the candidates whose model is gone'
          : 'A content wipe could not refund bids; refund them by hand',
      source: 'remove-all-content',
      userId: wipe.userId,
      moderatorId: wipe.actorUserId,
      ...failure,
    });
  return failures;
}

async function refundEachRemovedModel(
  models: { id: number; name: string; modelVersions: { id: number }[] }[]
): Promise<BidRefundFailure[]> {
  const versionIdsOf = (m: (typeof models)[number]) => m.modelVersions.map((v) => v.id);
  let removed: Set<number>;
  try {
    removed = new Set(
      await goneIds(
        'Model',
        models.map((m) => m.id)
      )
    );
  } catch (e) {
    return [
      {
        modelIds: models.map((m) => m.id),
        candidateVersionIds: models.flatMap(versionIdsOf),
        error: (e as Error).message,
      },
    ];
  }
  const failures: BidRefundFailure[] = [];
  for (const m of models) {
    if (!removed.has(m.id)) continue;
    const versionIds = versionIdsOf(m);
    try {
      const { refundFailed } = await refundBidsForVersions({
        versionIds,
        name: m.name,
        notificationKey: m.id,
      });
      if (refundFailed.length) failures.push({ versionIds, transactionIds: refundFailed });
    } catch (e) {
      failures.push({ versionIds, error: (e as Error).message });
    }
  }
  return failures;
}

const REMOVE_V3_COMMENTS_BATCH = 500;

/**
 * Moderator hard-wipe of a user's content. IRREVERSIBLE — unlike `deleteUser`
 * above, which soft-deletes and has a live inverse in `restoreUser`.
 *
 * `actorUserId` is the acting moderator when one exists. It is OPTIONAL because
 * one of the two callers genuinely has no user identity: `/api/mod/remove-all-
 * content` is a `WebhookEndpoint`, authenticated by a shared secret, so there is
 * no actor to thread. The tRPC caller (`user.removeAllContent`, a
 * `moderatorProcedure`) passes `ctx.user.id`.
 */
export const removeAllContent = async ({
  id,
  actorUserId = null,
  claimedModeratorId = null,
  archive = async (snapshot) =>
    (await import('~/server/services/csam.service-new')).archiveUserProfile(snapshot),
}: {
  id: number;
  actorUserId?: number | null;
  /** The webhook caller's unverified say-so; named on alerts only, never written as an actor. */
  claimedModeratorId?: number | null;
  /** Server-only: stores the profile and links before they are deleted. */
  archive?: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
}) => {
  if (isFeedbackCaptureOwner(id)) throw throwBadRequestError(FEEDBACK_CAPTURE_OWNER_REFUSAL);
  const alertedBy = { userId: id, actorUserId: actorUserId ?? claimedModeratorId };
  // Before any delete: a failed archive must delete nothing. The profile and links go straight after
  // it, which narrows (not closes) the window for an owner edit to be deleted unarchived.
  await archiveProfileBeforeModeratorChange({
    userId: id,
    actorId: actorUserId,
    fields: [...PROFILE_CLEAR_FIELDS, 'links'],
    archive,
  }).catch((error: unknown) => {
    logToAxiom({
      type: 'error',
      name: 'remove-all-content-archive-failed',
      userId: id,
      message: (error as Error)?.message,
    });
    throw new ProfileArchiveRefusedError({ cause: error });
  });
  await dbWrite.userLink.deleteMany({ where: { userId: id } });
  await dbWrite.userProfile.deleteMany({ where: { userId: id } });

  // The primary, as the deletes below: a row the replica has not seen yet is still deleted.
  const models = await dbWrite.model.findMany({
    where: { userId: id },
    select: { id: true, name: true, modelVersions: { select: { id: true } } },
  });
  const images = await dbWrite.image.findMany({
    where: { userId: id },
    select: { id: true, url: true },
  });
  const articles = await dbWrite.article.findMany({ where: { userId: id }, select: { id: true } });
  const collections = await dbWrite.collection.findMany({
    where: { userId: id },
    select: { id: true },
  });

  // sort deletes by least impactful to most impactful
  await dbWrite.imageReaction.deleteMany({ where: { userId: id } });
  await dbWrite.articleReaction.deleteMany({ where: { userId: id } });
  await dbWrite.$executeRaw`DELETE FROM "CommentV3Reaction" WHERE "userId" = ${id}`;
  // Deleting a bounty cascades the supporter rows an unsettled award or refund is paid from, so an
  // unsettled payout is settled first and an open bounty's supporters are refunded.
  const owing = await dbWrite.$queryRaw<{ id: number; pending: boolean; open: boolean }[]>`
    SELECT b.id, ${payoutPendingSql} AS pending,
      (NOT b.complete AND NOT b.refunded) AS open
    FROM "Bounty" b
    WHERE b."userId" = ${id}
      AND (${payoutPendingSql} OR (NOT b.complete AND NOT b.refunded
        AND EXISTS (SELECT 1 FROM "BountyBenefactor" bb WHERE bb."bountyId" = b.id)))`;
  const keptBountyIds: number[] = [];
  if (owing.length) {
    const { claimBountyRefundForDelete, settleBountyPayout, refundUnpayableBountyAward } =
      await import('~/server/services/bounty.service');
    const settle = async (bountyId: number, firstAttempt = false) =>
      (await settleBountyPayout(bountyId, {
        firstAttempt,
        refundDescription: 'Refund reason: owner content removed',
      })) || (await refundUnpayableBountyAward(bountyId));
    for (const { id: bountyId, pending, open } of owing) {
      let settled = false;
      try {
        // A pending award is paid before the claim turns the bounty into a refund.
        settled = !pending || (await settle(bountyId));
        if (settled && open) {
          const claim = await claimBountyRefundForDelete(bountyId);
          if (claim?.owed) settled = await settle(bountyId, claim.firstAttempt);
        }
      } catch (e) {
        settled = false;
        logToAxiom({
          name: 'remove-all-content',
          type: 'error',
          message: `Bounty payout failed - ${(e as Error).message}`,
          userId: id,
          bountyId,
        });
      }
      if (!settled) keptBountyIds.push(bountyId);
    }
    if (keptBountyIds.length)
      logToAxiom({
        name: 'remove-all-content',
        type: 'error',
        message: 'Kept bounties whose payout is not settled, hidden until it settles',
        userId: id,
        bountyIds: keptBountyIds,
      });
  }
  // Read on the primary with the delete's own filter, so the index loses exactly what is deleted.
  const bounties = await dbWrite.bounty.findMany({
    where: { userId: id, id: { notIn: keptBountyIds } },
    select: { id: true },
  });
  await dbWrite.collection.deleteMany({ where: { userId: id } });

  const doomedEntries = Prisma.sql`SELECT be.id FROM "BountyEntry" be
    WHERE be."userId" = ${id}
      AND NOT EXISTS (SELECT 1 FROM "BountyBenefactor" bb WHERE bb."awardedToId" = be.id)`;
  await dbWrite.$executeRaw`DELETE FROM "BountyEntry" WHERE id IN (${doomedEntries})`;
  // An award recorded for manual resolution keeps the bounty hidden.
  const awardTable = await bountyUnpaidAwardTableExists(dbWrite);
  const keepsBounty = openUnpaidBountyAwardSql(Prisma.raw('b.id'), awardTable);
  const doomedBounties = Prisma.sql`SELECT b.id FROM "Bounty" b
    WHERE b."userId" = ${id} AND b.id <> ALL(${keptBountyIds}::int[]) AND NOT ${keepsBounty}`;
  // Keep the first record: a second wipe must not overwrite availabilityBeforeRemoval with Private.
  await dbWrite.$executeRaw`
    WITH gone AS (DELETE FROM "Bounty" WHERE id IN (${doomedBounties}) RETURNING id),
    hidden AS (
      UPDATE "Bounty" b
      SET availability = 'Private'::"Availability",
          meta = ${asJsonbObjectSql('b.meta')} || jsonb_build_object(
            'removedWithOwner', true,
            'availabilityBeforeRemoval', b.availability
          )
      WHERE b."userId" = ${id} AND (b.id = ANY(${keptBountyIds}::int[]) OR ${keepsBounty})
        AND b.id NOT IN (SELECT id FROM gone)
        AND (b.meta ->> 'removedWithOwner') IS DISTINCT FROM 'true'
    )
    SELECT 1`;
  await dbWrite.$executeRaw`DELETE FROM "ResourceReview" WHERE "userId" = ${id}`;
  // Batched so no transaction outlives its timeout; one with replies stays as a placeholder.
  const v3Ids = (
    await dbWrite.$queryRaw<{ id: number }[]>`
      SELECT id FROM "CommentV3"
      WHERE "userId" = ${id} AND "deletedAt" IS NULL`
  ).map((r) => r.id);
  for (let i = 0; i < v3Ids.length; i += REMOVE_V3_COMMENTS_BATCH) {
    const batch = v3Ids.slice(i, i + REMOVE_V3_COMMENTS_BATCH);
    afterCommentsV3Deleted(await dbWrite.$transaction((tx) => deleteCommentsV3(tx, batch)));
  }
  await dbWrite.$executeRaw`DELETE FROM "Article" WHERE "userId" = ${id}`;
  const content = kyselyOver(dbWrite);
  const actor: DeleteActor = actorUserId
    ? { id: actorUserId, isModerator: true }
    : { system: 'remove-all-content' };
  const postIds = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Post" WHERE "userId" = ${id}`;
  await deletePostRows(content, {
    ids: postIds.map((p) => p.id),
    actor,
    where: fromPrismaSql(
      Prisma.sql`"userId" = ${id} AND NOT ${postHoldsHeldTextSql(Prisma.raw('"Post".id'))}`
    ),
  });
  // primary: the versions the delete below removes, one the replica lacks included
  const versions = await dbWrite.modelVersion.findMany({
    where: { model: { userId: id } },
    select: { id: true },
  });
  // Locked models included: the weights lock never blocks a moderator's removal.
  await withVersionAirBust(
    versions.map((version) => version.id),
    () => dbWrite.$executeRaw`DELETE FROM "Model" WHERE "userId" = ${id}`
  );
  await dbWrite.$executeRaw`DELETE FROM "ChatMessage" WHERE "userId" = ${id}`;
  await dbWrite.$executeRaw`DELETE FROM "ChatMember" WHERE "userId" = ${id}`;
  // Rows, storage objects and caches; then any image uploaded since the list was read.
  await deleteImages(
    images.map((i) => i.id),
    { actor, moderatorDelete: true }
  );
  const lateImageIds = await dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Image" WHERE "userId" = ${id}`;
  await deleteImages(
    lateImageIds.map((i) => i.id),
    { actor, onlyWhere: Prisma.sql`"userId" = ${id}`, moderatorDelete: true }
  );
  await refreshProfilePicturesForUsers([id]);

  // The main-database wipe is done. A step that throws is logged and named in `incomplete`, and the
  // next step still runs.
  const incomplete: string[] = [];
  const failed = (step: string, message: string, details?: Record<string, unknown>) => {
    incomplete.push(step);
    logToAxiom({
      name: 'remove-all-content',
      type: 'error',
      message: `Step failed after the wipe: ${message}`,
      step,
      userId: id,
      ...details,
    });
  };
  const runStep = async (step: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (error) {
      failed(step, (error as Error)?.message);
    }
  };
  const unindex = (step: string, index: typeof modelsSearchIndex, rows: { id: number }[]) =>
    runStep(step, () =>
      index.queueUpdate(
        rows.map((r) => ({ id: r.id, action: SearchIndexUpdateQueueAction.Delete }))
      )
    );

  await unindex('index-models', modelsSearchIndex, models);
  await runStep('content-counts', () => userContentOverviewCache.refresh(id));
  await unindex('index-image-metrics', imagesMetricsSearchIndex, images);
  await unindex('index-articles', articlesSearchIndex, articles);
  await unindex('index-collections', collectionsSearchIndex, collections);
  await unindex('index-bounties', bountiesSearchIndex, bounties);
  await runStep('index-kept-bounties', async () => {
    const hidden = await hiddenKeptBounties([...keptBountyIds, ...bounties.map((b) => b.id)]);
    if (hidden.length)
      await bountiesSearchIndex.queueUpdate(
        hidden.map(({ id }) => ({ id, action: SearchIndexUpdateQueueAction.Delete }))
      );
  });
  await unindex('index-user', usersSearchIndex, [{ id }]);

  await runStep('user-metrics', () => userMetrics.queueUpdate(id));
  await runStep('article-metrics', () => articleMetrics.queueUpdate(articles.map((a) => a.id)));

  const refundFailures = await refundBidsForRemovedModels(models, alertedBy);
  if (refundFailures.length) failed('bid-refunds', 'some bids were not refunded');

  // ── App Blocks per-user storage ─────────────────────────────────────────────
  // A user's App Storage rows live in per-app `app_<slug>` schemas in the separate
  // apps database, so nothing above this point reaches them.
  //
  // 🔴 LAST, AND LOG-AND-CONTINUE: the main-database wipe is already complete and
  // no transaction spans the two databases, so a failure here is logged and named
  // in `incomplete`, never thrown. Recover by hand with
  // `apps.mod.userStorage.purgeAccount`.
  //
  // Dynamic import: this module is already enormous and the purge service pulls in
  // the apps-db pool, which nothing else on this path needs.
  //
  // The purge writes its audit row before deleting anything; keep it that way.
  //
  // 🔴 READ THE RESULT, DO NOT ONLY CATCH. The sweep resolves even when apps fail
  // (they land in `failures[]`), so a bare try/catch sees a clean resolve.
  try {
    const { purgeUserAppStorageForAccountWipe } = await import(
      '~/server/services/apps/user-storage-purge.service'
    );
    const result = await purgeUserAppStorageForAccountWipe({ targetUserId: id, actorUserId });
    if (result.failures.length > 0) {
      failed('app-storage', `${result.failures.length} app(s) failed`);
      // eslint-disable-next-line no-console
      console.warn(
        `[removeAllContent] App Blocks per-user storage purge INCOMPLETE (userId=${id}): ` +
          `${result.failures.length} app(s) failed, ${result.totals.appCount} purged. ` +
          `The content wipe COMPLETED and is unaffected — re-run via ` +
          `apps.mod.userStorage.purgeAccount. Failures: ` +
          result.failures
            .map((f) => `${f.slug}(${f.auditEventId ?? 'no-audit-row'}): ${f.error}`)
            .join('; ')
      );
    }
    if (result.schemasTruncated) {
      // The THIRD way the sweep can complete having deliberately skipped rows,
      // alongside `failures[]` and `unmappedSchemas[]`. Unreachable today (the cap
      // is 500 against ~20 schemas), but a reader of this block would reasonably
      // assume all three conditions are covered, and two of three is how the next
      // silent partial wipe happens.
      // 🔴 DO NOT tell the operator to re-run `purgeAccount` here. That path
      // enumerates the same `information_schema` names, `.sort()`s them and takes
      // the same `.slice(0, MAX)` — so a re-run drops exactly the same schemas,
      // deterministically, forever. (Re-running genuinely does help for
      // `failures[]`, which is transient, and the `unmappedSchemas` warning
      // correctly asks for a human; this one needed its own remedy.)
      failed('app-storage-truncated', 'schema sweep hit its candidate cap');
      // eslint-disable-next-line no-console
      console.warn(
        `[removeAllContent] App Blocks per-user storage: the schema sweep for userId=${id} ` +
          `hit its candidate cap, so some schemas were NOT examined — and re-running ` +
          `purgeAccount would skip the SAME ones (the candidate list is sorted and ` +
          `truncated deterministically). Purge the remaining apps individually via ` +
          `apps.mod.userStorage.purgeApp, or raise APP_USER_STORAGE_MAX_SCHEMAS. ` +
          `NOTE: purgeApp records as a MODERATOR purge, so its audit row keeps the ` +
          `per-key snapshot (key names, sizes, md5 fingerprints) that the wipe path ` +
          `deliberately withholds for an erased account — prefer raising the cap.`
      );
    }
    if (result.unmappedSchemas.length > 0) {
      // Reported separately because it is a different condition with a different
      // remedy: these schemas hold the user's rows but map to no single AppBlock,
      // so the sweep deliberately skipped them and they need a human.
      failed('app-storage-unmapped', `${result.unmappedSchemas.length} unmapped schema(s)`);
      // eslint-disable-next-line no-console
      console.warn(
        `[removeAllContent] App Blocks per-user storage: ${result.unmappedSchemas.length} ` +
          `schema(s) hold rows for userId=${id} but map to no single app block and were SKIPPED: ` +
          result.unmappedSchemas.join(', ')
      );
    }
  } catch (err) {
    // The enumeration-stage faults only — a dead apps DB, a bad pool checkout.
    failed('app-storage', err instanceof Error ? err.message : String(err));
    // eslint-disable-next-line no-console
    console.warn(
      `[removeAllContent] App Blocks per-user storage purge failed (userId=${id}); ` +
        `the content wipe COMPLETED and is unaffected — re-run via apps.mod.userStorage.purgeAccount: ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }

  const docStoreError = await wipeAccountFromDocStore(id);
  if (docStoreError) failed('doc-store', docStoreError);

  return { incomplete };
};

/**
 * The App Blocks DOCUMENT STORE half of an account wipe (`purgeViewerDocuments`, the store's one
 * account-erasure entry point in `doc-store-purge.ts`, over `DocStoreMaintenance.wipeAccount`):
 * private documents, authored shared documents and marks deleted, usage released, in
 * every app. Same posture as the per-user storage purge above, for the same reasons: it runs
 * LAST, in a separate database with no transaction spanning the two, and NEVER throws into the
 * wipe: a failure is logged and returned for `incomplete`.
 *
 * RETRY: nothing retries it automatically. A wiped account leaves no state in the main database
 * that a sweep could find it by (the user row stays, with no flag), so the review-storage sweep's
 * pattern does not transfer. The wipe is idempotent, so the retry is re-running the content wipe
 * (`user.removeAllContent`, or the webhook) for that user: every step of it, this one included,
 * only removes what is still there. A namespace that failed rolled back in full.
 */
async function wipeAccountFromDocStore(userId: number): Promise<string | null> {
  try {
    const { purgeViewerDocuments } = await import('~/server/services/apps/doc-store-purge');
    const result = await purgeViewerDocuments(userId);
    if (result.failures.length > 0) {
      // eslint-disable-next-line no-console
      console.warn(
        `[removeAllContent] App Blocks document store wipe INCOMPLETE (userId=${userId}): ` +
          `${result.failures.length} namespace(s) failed and were left unchanged, ` +
          `${result.namespaces.length} wiped. The content wipe COMPLETED and is unaffected — ` +
          `re-run user.removeAllContent for this user to retry. Failures: ` +
          result.failures.map((f) => `${f.appId}/${f.ns}: ${f.error}`).join('; ')
      );
      return `${result.failures.length} namespace(s) failed`;
    }
    return null;
  } catch (err) {
    const { isDocStoreError } = await import('~/server/services/apps/doc-store.types');
    // No store connection, or one the store refuses: nothing can be removed through it. Not
    // logged, because that is every wipe in an environment without the store. Rows CAN survive
    // here if the store was configured, written to, and then disabled or pointed at a role it
    // refuses (logged once, by the store instance); re-running the wipe once the store is back
    // removes them.
    if (isDocStoreError(err, 'storage_disabled')) return null;
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console
    console.warn(
      `[removeAllContent] App Blocks document store wipe failed (userId=${userId}); ` +
        `the content wipe COMPLETED and is unaffected — re-run user.removeAllContent for this ` +
        `user to retry: ${message}`
    );
    return message;
  }
}

export const getUserCosmetics = async ({
  userId,
  equipped,
}: GetUserCosmeticsSchema & { userId: number }) =>
  (await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_8))
    ? readUserCosmeticsViaKysely(kyselyRead, { userId, equipped })
    : readUserCosmeticsViaPrisma(dbRead, { userId, equipped });

export async function getBasicDataForUsers(userIds: number[]) {
  return await userBasicCache.fetch(userIds);
}

export async function deleteBasicDataForUser(userId: number) {
  await userBasicCache.refresh(userId);
}

/**
 * The cosmetics each user wears, for every surface that draws a user beside content (feeds, cards,
 * search). A `SidebarBackground` is left out: only the profile page draws it, from its own read.
 */
export async function getCosmeticsForUsers(userIds: number[]) {
  const userCosmetics = await userCosmeticCache.fetch(userIds);
  const cosmeticIds = [
    ...new Set(Object.values(userCosmetics).flatMap((x) => x.cosmetics.map((y) => y.cosmeticId))),
  ];
  const cosmetics = await cosmeticCache.fetch(cosmeticIds);
  return Object.fromEntries(
    Object.values(userCosmetics).map((x) => [
      x.userId,
      x.cosmetics
        .map((y) => ({
          ...y,
          cosmetic: cosmetics[y.cosmeticId],
        }))
        .filter((y) => y.cosmetic?.type !== CosmeticType.SidebarBackground),
    ])
  );
}

export async function deleteUserCosmeticCache(userId: number) {
  await userCosmeticCache.refresh(userId);
  // The creator card carries the worn cosmetics too.
  await bustUserCreatorCache(userId);
}

export async function getProfilePicturesForUsers(userIds: number[]) {
  return await profilePictureCache.fetch(userIds);
}

export type CachedUserCosmeticsAndProfilePicture = Pick<
  UserWithCosmetics,
  'profilePicture' | 'cosmetics'
> & { showcaseHat?: ShowcaseHat | null };

/**
 * The `profilePicture` and `cosmetics` that `userWithCosmeticsSelect` nests, in that shape, from the
 * user caches — one batch per cache for every id. Returns a lookup; a user with neither gets
 * `{ profilePicture: null, cosmetics: [] }`, as the nested select gives.
 */
export async function getCosmeticsAndProfilePicturesForUsers(
  userIds: number[],
  // Only for surfaces that draw it (UserAvatar `withShowcaseHat`): it is one more cache read.
  { showcaseHat = false }: { showcaseHat?: boolean } = {}
): Promise<(userId: number) => CachedUserCosmeticsAndProfilePicture> {
  const ids = [...new Set(userIds)];
  if (!ids.length)
    return () => ({
      profilePicture: null,
      ...(showcaseHat && { showcaseHat: null }),
      cosmetics: [],
    });

  const [profilePictures, cosmetics, showcaseHats] = await Promise.all([
    getProfilePicturesForUsers(ids),
    getCosmeticsForUsers(ids),
    showcaseHat ? getShowcaseHatsForUsers(ids) : undefined,
  ]);

  return (userId) => ({
    profilePicture: profilePictures[userId] ?? null,
    ...(showcaseHats && { showcaseHat: showcaseHats[userId] ?? null }),
    cosmetics: (cosmetics[userId] ?? []).flatMap(({ data, cosmetic }) =>
      cosmetic
        ? [
            {
              data,
              cosmetic: {
                id: cosmetic.id,
                data: cosmetic.data,
                type: cosmetic.type,
                source: cosmetic.source,
                name: cosmetic.name,
              },
            },
          ]
        : []
    ),
  });
}

export async function deleteUserProfilePictureCache(userId: number) {
  await profilePictureCache.refresh(userId);
}

/** `getPictureUserIds` on the primary. */
export async function getProfilePictureUserIds(imageIds: number[]) {
  return getPictureUserIds(dbWrite, imageIds);
}

export const PROFILE_PICTURE_SESSION_REFRESH_CONCURRENCY = 10;

function logProfilePictureRefreshError(error: unknown, meta: Record<string, unknown>) {
  logToAxiom({
    type: 'error',
    name: 'profile-picture-cache-refresh',
    message: (error as Error)?.message,
    ...meta,
  });
}

/**
 * Re-reads these users' cached profile pictures after a write changed or removed one, and refreshes
 * their sessions, whose shape carries the picture's url. For a user whose picture is under an
 * owner-hidden hold or carries a block marker, a `User.image` naming it is cleared first
 * (`clearHeldUserImages`), and their basic-user cache entry and search document are refreshed too.
 * Never throws: the write it follows has committed.
 */
export async function refreshProfilePicturesForUsers(userIds: number[]) {
  const ids = [...new Set(userIds)];
  if (!ids.length) return;
  const step = async (name: string, run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (error) {
      logProfilePictureRefreshError(error, { userIds: ids.join(','), step: name });
      alertRefreshStepFailure(name);
    }
  };
  let heldIds: number[] = [];
  await step('clear-image', async () => {
    heldIds = await clearHeldUserImages(dbWrite, ids);
  });
  await step('picture-cache', () => profilePictureCache.refresh(ids));
  if (heldIds.length) {
    await step('basic-cache', () => userBasicCache.refresh(heldIds));
    await step('search-index', () =>
      usersSearchIndex.queueUpdate(
        heldIds.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
      )
    );
  }
  // Bulk moderation (an adjust-tag-level batch, a bulk block) can pass many users.
  await limitConcurrency(
    ids.map((id) => async () => {
      try {
        await refreshSession(id, { sendSignal: false, caller: 'profile' });
      } catch (error) {
        logProfilePictureRefreshError(error, { userIds: String(id) });
        alertRefreshStepFailure('session');
      }
    }),
    PROFILE_PICTURE_SESSION_REFRESH_CONCURRENCY
  );
}

/**
 * For a write that changed images' rating or ingestion: refreshes the cached profile picture of
 * every user whose picture is one of them, so the avatar gate applies the new rating now rather
 * than at the cache TTL. Never throws, for the same reason as `refreshProfilePicturesForUsers`.
 */
export async function refreshProfilePicturesForImages(imageIds: number[]) {
  let userIds: number[];
  try {
    userIds = await getProfilePictureUserIds(imageIds);
  } catch (error) {
    logProfilePictureRefreshError(error, { imageIds: imageIds.join(',') });
    return;
  }
  await refreshProfilePicturesForUsers(userIds);
}

// #region [article engagement]
export const getUserArticleEngagements = async ({ userId }: { userId: number }) => {
  const engagements = await dbRead.articleEngagement.findMany({
    where: { userId },
    select: { articleId: true, type: true },
  });
  return engagements.reduce<Partial<Record<ArticleEngagementType, number[]>>>(
    (acc, { articleId, type }) => ({ ...acc, [type]: [...(acc[type] ?? []), articleId] }),
    {}
  );
};

export const getUserBookmarkedArticles = async ({ userId }: { userId: number }) => {
  const collection =
    (await dbRead.collection.findFirst({
      where: { userId, type: CollectionType.Article, mode: CollectionMode.Bookmark },
    })) ?? (await ensureBookmarkCollection({ userId, type: CollectionType.Article }));

  const bookmarked = await dbRead.collectionItem.findMany({
    where: { collectionId: collection.id },
    select: { articleId: true },
  });

  return bookmarked.map(({ articleId }) => articleId);
};

export const getUserBookmarkedModels = async ({ userId }: { userId: number }) => {
  // TODO should we be using resourceReview instead to get versions?

  const collections = await getUserBookmarkCollections({ userId });
  const collection = collections.find((c) => c.type === CollectionType.Model);
  if (!collection) {
    // this should be impossible, but now that I've said that, it'll happen
    throw throwNotFoundError('Could not find a matching collection.');
  }

  const bookmarked = await dbRead.collectionItem.findMany({
    where: { collectionId: collection.id },
    select: { modelId: true },
  });

  return bookmarked.map(({ modelId }) => modelId).filter(isDefined);
};

const leaderboardRankInsert = ({
  leaderboardFilter,
  userFilter,
  onConflict = Prisma.empty,
  carriedBoardIds = [],
}: {
  leaderboardFilter: Prisma.Sql;
  userFilter: Prisma.Sql;
  onConflict?: Prisma.Sql;
  /**
   * Boards not populated for today: read their latest day in the last week so their badges carry
   * over. Older than that they drop out, so a long-dead board can't bring back stale ranks.
   */
  carriedBoardIds?: string[];
}) => {
  // Bound only when a board is carried: the plain rebuild binds nothing, which
  // leaderboard-rank-showcase.test.ts relies on to catch a board list hiding in a parameter.
  const carried = carriedBoardIds.length;
  // One index-backed max per carried board, not per row: a board can miss more than one night.
  const carriedDays = carried
    ? Prisma.sql`carried_day AS (
        SELECT c.id, (
          SELECT max(r.date) FROM "LeaderboardResult" r
          WHERE r."leaderboardId" = c.id AND r.date < current_date AND r.date >= current_date - 7
        ) AS day
        FROM unnest(${carriedBoardIds}::text[]) AS c(id)
      ),`
    : Prisma.empty;
  const dayFilter = carried
    ? Prisma.sql`(
        (lr.date = current_date AND lr."leaderboardId" <> ALL(${carriedBoardIds}::text[]))
        OR (lr."leaderboardId", lr.date) IN (SELECT id, day FROM carried_day)
      )`
    : Prisma.sql`lr.date = current_date`;
  return Prisma.sql`
  WITH ${carriedDays} user_positions AS (
    SELECT
      lr."userId",
      lr."leaderboardId",
      l."title",
      lr.position,
      -- The showcase is a PREFERENCE, not a filter. Applied as a WHERE clause it
      -- deleted the badge outright whenever the showcased board couldn't produce
      -- one — a RED-exclusive or non-public board, or one the user has since
      -- dropped out of the top 100 on. Measured on prod 2026-08-14: 62 users had
      -- a top-100 placement on an eligible board and no UserRank row at all.
      row_number() OVER (
        PARTITION BY lr."userId"
        ORDER BY
          (lr."leaderboardId" IS NOT DISTINCT FROM u."leaderboardShowcase") DESC,
          lr."position",
          -- Without a full tiebreak, a tied member's stored board could change between runs.
          (lr."leaderboardId" LIKE '%-red'),
          lr."leaderboardId"
      ) row_num
    FROM "User" u
    JOIN "LeaderboardResult" lr ON lr."userId" = u.id
    JOIN "Leaderboard" l ON l.id = lr."leaderboardId" AND l.public
    WHERE ${dayFilter}
      AND lr.position <= 100
      ${leaderboardFilter}
      ${userFilter}
  ),
  -- "Cosmetic" has no index on leaderboardId; scan it once rather than per user.
  board_cosmetic AS MATERIALIZED (
    SELECT "leaderboardId", "leaderboardPosition", data ->> 'url' AS url
    FROM "Cosmetic"
    WHERE "leaderboardId" IS NOT NULL
  ),
  lowest_position AS (
    SELECT
      up."userId",
      up.position,
      up."leaderboardId",
      up."title" "leaderboardTitle",
      -- A -red board with no cosmetics of its own shows its twin's tier for the stored position.
      -- This is only the rank line's image: nothing is granted to the member's inventory.
      (SELECT c.url
       FROM board_cosmetic c
       WHERE c."leaderboardId" = COALESCE(
           (SELECT own."leaderboardId" FROM board_cosmetic own
            WHERE own."leaderboardId" = up."leaderboardId" LIMIT 1),
           regexp_replace(up."leaderboardId", '-red$', '')
         )
         AND up.position <= c."leaderboardPosition"
       ORDER BY c."leaderboardPosition"
       LIMIT 1) as "leaderboardCosmetic"
    FROM user_positions up
    WHERE row_num = 1
  )
  INSERT INTO "UserRank" ("userId", "leaderboardRank", "leaderboardId", "leaderboardTitle", "leaderboardCosmetic")
  SELECT
    "userId",
    position,
    "leaderboardId",
    "leaderboardTitle",
    "leaderboardCosmetic"
  FROM lowest_position
  ${onConflict};
`;
};

export const updateLeaderboardRank = async ({
  leaderboardIds,
  carriedBoardIds,
  builtMarkerKey,
}: {
  leaderboardIds?: string | string[];
  carriedBoardIds?: string[];
  /** KeyValue key set to Postgres `current_date` in the same transaction as the rebuild. */
  builtMarkerKey?: string;
} = {}) => {
  if (leaderboardIds && !Array.isArray(leaderboardIds)) leaderboardIds = [leaderboardIds];

  const leaderboardFilter = leaderboardIds
    ? Prisma.sql`AND lr."leaderboardId" IN (${Prisma.join(leaderboardIds as string[])})`
    : Prisma.empty;

  await dbWrite.$transaction([
    // Truncate the table - much faster than DELETE and we're rebuilding anyway
    dbWrite.$executeRaw`TRUNCATE TABLE "UserRank";`,
    // Only insert users with top 100 ranks (position <= 100)
    dbWrite.$executeRaw(
      leaderboardRankInsert({ leaderboardFilter, userFilter: Prisma.empty, carriedBoardIds })
    ),
    // current_date is fixed at transaction start, so the marker names the day the insert read.
    ...(builtMarkerKey
      ? [
          dbWrite.$executeRaw`
            INSERT INTO "KeyValue" (key, value) VALUES (${builtMarkerKey}, to_jsonb(current_date::text))
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        ]
      : []),
  ]);
};

/**
 * Per-user variant, for when a user changes their showcase and expects to see it.
 * `updateLeaderboardRank` cannot serve that: it TRUNCATEs a table the whole site
 * reads, so calling it on a profile save blanks every user's badge mid-rebuild.
 * Measured on the prod replica 2026-08-14: 0.87 ms scoped vs 196 ms full.
 *
 * Upsert-only, deliberately. Deleting first would strip a badge and then have nothing
 * to replace it with on any day the 23:00 population failed — the exact symptom this
 * path exists to fix, re-entered through a new door. `prepare-leaderboard` guards the
 * nightly rebuild with `isLeaderboardPopulated` for that reason, and removal stays that
 * job's business: under the ordering above a user with any eligible placement always
 * produces a row, so a save never needs to remove one. It also keeps two concurrent
 * saves off a delete-then-insert race into the `UserRank` primary key.
 */
export const updateLeaderboardRankForUsers = async ({
  userIds,
}: {
  userIds: number | number[];
}) => {
  const ids = Array.isArray(userIds) ? userIds : [userIds];
  if (!ids.length) return;

  await dbWrite.$executeRaw(
    leaderboardRankInsert({
      leaderboardFilter: Prisma.empty,
      userFilter: Prisma.sql`AND u.id IN (${Prisma.join(ids)})`,
      onConflict: Prisma.sql`
    ON CONFLICT ("userId") DO UPDATE SET
      "leaderboardRank" = EXCLUDED."leaderboardRank",
      "leaderboardId" = EXCLUDED."leaderboardId",
      "leaderboardTitle" = EXCLUDED."leaderboardTitle",
      "leaderboardCosmetic" = EXCLUDED."leaderboardCosmetic"`,
    })
  );
};

/**
 * Bulk unpublish all models for a banned user using efficient SQL operations.
 * This replaces individual unpublishModelById calls with bulk operations.
 * Also handles bulk bid deletion and refunds in minimal queries.
 */
async function bulkUnpublishModelsForBannedUser({
  odRef,
  odRefuserId,
}: {
  odRef: number;
  odRefuserId: number;
}) {
  const now = new Date();
  const unpublishedAt = now.toISOString();
  const unpublishedMeta = JSON.stringify(
    bannedUserUnpublishMeta({ actorId: odRefuserId, unpublishedAt })
  );

  // Get all models and their versions that need to be unpublished
  const modelsToUnpublish = await dbRead.model.findMany({
    where: {
      userId: odRef,
      status: { in: [ModelStatus.Published, ModelStatus.Scheduled] },
    },
    select: {
      id: true,
      modelVersions: {
        where: { status: { in: [ModelStatus.Published, ModelStatus.Scheduled] } },
        select: { id: true },
      },
    },
  });

  if (modelsToUnpublish.length === 0) {
    return { modelsUnpublished: 0, versionsUnpublished: 0, bidsRefunded: 0 };
  }

  const modelIds = modelsToUnpublish.map((m) => m.id);
  const versionIds = modelsToUnpublish.flatMap((m) => m.modelVersions.map((v) => v.id));

  let unpublishedPostIds: number[] = [];
  // Bulk update models and versions in a transaction
  await dbWrite.$transaction(
    async (tx) => {
      // Update all models to Unpublished status
      await tx.$executeRaw`
        UPDATE "Model"
        SET
          status = ${ModelStatus.UnpublishedViolation}::"ModelStatus",
          meta = ${asJsonbObjectSql('meta')} || ${unpublishedMeta}::jsonb,
          -- Raw SQL skips @updatedAt; the creator score re-scores owners from it.
          "updatedAt" = now()
        WHERE id IN (${Prisma.join(modelIds)})
      `;

      // Update all model versions to Unpublished status
      if (versionIds.length > 0) {
        await tx.$executeRaw`
          UPDATE "ModelVersion"
          SET
            status = ${ModelStatus.Unpublished}::"ModelStatus",
            meta = ${asJsonbObjectSql('meta')} || ${unpublishedMeta}::jsonb
          WHERE id IN (${Prisma.join(versionIds)})
        `;

        // Update posts to unpublish them
        const unpublishedPosts = await tx.$queryRaw<{ id: number }[]>`
          UPDATE "Post"
          SET
            metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
              'unpublishedAt', ${unpublishedAt},
              'unpublishedBy', ${odRefuserId},
              'prevPublishedAt', "publishedAt"
            ),
            "publishedAt" = NULL
          WHERE
            "publishedAt" IS NOT NULL
            AND "userId" = ${odRef}
            AND "modelVersionId" IN (${Prisma.join(versionIds)})
          RETURNING id
        `;
        unpublishedPostIds = unpublishedPosts.map((post) => post.id);
      }
    },
    { timeout: 60000 }
  );
  syncReviewsOfMovedPosts({
    change: 'unpublish',
    postIds: unpublishedPostIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });

  // Bust user model count cache
  await userModelCountCache.refresh(odRef);

  // === Bulk bid deletion and refund ===
  let bidsRefunded = 0;

  if (versionIds.length > 0) {
    // Get active auctions
    const activeAuctions = await dbRead.auction.findMany({
      where: { startAt: { lte: now }, endAt: { gt: now } },
      select: { id: true },
    });
    const auctionIds = activeAuctions.map((a) => a.id);

    if (auctionIds.length > 0) {
      // Get all bids to refund (not already refunded)
      const bidsToRefund = await dbRead.bid.findMany({
        where: {
          auctionId: { in: auctionIds },
          entityId: { in: versionIds },
          isRefunded: false,
          deleted: false,
        },
        select: { id: true, userId: true, amount: true },
      });

      if (bidsToRefund.length > 0) {
        // Bulk refund all bids - chunk to avoid payload size limits
        const REFUND_BATCH_SIZE = 500;
        const refundTransactions = bidsToRefund.map((bid) => ({
          fromAccountId: 0, // Central bank
          toAccountId: bid.userId,
          amount: bid.amount,
          type: TransactionType.Refund,
          description: 'Bid refund - user banned',
          externalTransactionId: `bid-refund-ban-${odRef}-${bid.id}`,
        }));

        // Process refunds in batches
        for (let i = 0; i < refundTransactions.length; i += REFUND_BATCH_SIZE) {
          const batch = refundTransactions.slice(i, i + REFUND_BATCH_SIZE);
          try {
            await createBuzzTransactionMany(batch);
          } catch (error) {
            logToAxiom({
              type: 'error',
              name: 'ban-user-bulk-refund',
              message: error instanceof Error ? error.message : String(error),
              userId: odRef,
              bidCount: batch.length,
              batchIndex: i / REFUND_BATCH_SIZE,
            });
          }
        }

        // Mark all bids as deleted and refunded
        await dbWrite.bid.updateMany({
          where: { id: { in: bidsToRefund.map((b) => b.id) } },
          data: { deleted: true, isRefunded: true },
        });

        // Send ONE notification to all affected users
        const affectedUserIds = uniq(bidsToRefund.map((b) => b.userId));
        const bidDetails: DetailsCanceledBid = {
          name: null, // Multiple models affected
          reason: 'User banned',
          recurring: false,
        };
        await createNotification({
          userIds: affectedUserIds,
          category: NotificationCategory.System,
          type: 'canceled-bid-auction',
          key: `canceled-bid-auction:ban:${odRef}:${formatDate(now, 'YYYY-MM-DD')}`,
          details: bidDetails,
        });

        bidsRefunded = bidsToRefund.length;
      }
    }

    // Handle recurring bids - get users first for notification
    const recurringBids = await dbRead.bidRecurring.findMany({
      where: { entityId: { in: versionIds } },
      select: { id: true, userId: true },
    });

    if (recurringBids.length > 0) {
      // Delete all recurring bids
      await dbWrite.bidRecurring.deleteMany({
        where: { id: { in: recurringBids.map((r) => r.id) } },
      });

      // Send ONE notification for recurring bid cancellations
      const recurringUserIds = uniq(recurringBids.map((r) => r.userId));
      const recurringDetails: DetailsCanceledBid = {
        name: null,
        reason: 'User banned',
        recurring: true,
      };
      await createNotification({
        userIds: recurringUserIds,
        category: NotificationCategory.System,
        type: 'canceled-bid-auction',
        key: `canceled-bid-auction:recurring:ban:${odRef}:${formatDate(now, 'YYYY-MM-DD')}`,
        details: recurringDetails,
      });
    }
  }

  return {
    modelsUnpublished: modelIds.length,
    versionsUnpublished: versionIds.length,
    bidsRefunded,
  };
}

export class AlreadyBannedError extends Error {
  constructor(id: number) {
    super(`User ${id} is already banned`);
  }
}

/**
 * The ban's media block: every image of the user not already Blocked, as 'moderated' unless it holds
 * a CSAM reason. The block outlives an account restore: the grace-block breadcrumbs come off every
 * image of the user in the same write, including one already grace-blocked, which keeps its state.
 */
export async function blockBannedUserImages(userId: number) {
  await dbWrite.$executeRaw`
    UPDATE "Image"
    SET
      ingestion = 'Blocked'::"ImageIngestionStatus",
      "nsfwLevel" = CASE WHEN ingestion = 'Blocked'::"ImageIngestionStatus" THEN "nsfwLevel"
        ELSE ${NsfwLevel.Blocked} END,
      "blockedFor" = CASE
        WHEN ingestion = 'Blocked'::"ImageIngestionStatus" OR ${csamBlockedSql()}
        THEN "blockedFor" ELSE ${BlockedReason.Moderated} END,
      "metadata" = ${withoutGraceMarkersSql()},
      "updatedAt" = NOW()
    WHERE "userId" = ${userId}
      AND (ingestion <> 'Blocked'::"ImageIngestionStatus"
        OR ("metadata" -> ${PRIOR_INGESTION_KEY}::text) IS NOT NULL)
  `;
  await evictHomeBlocksForImages({ userId });
  await refreshOwnModelShowcases(userId);
}

/** Never throws: the block has committed. Call-site import: post.service imports this module. */
async function refreshOwnModelShowcases(userId: number) {
  await import('~/server/services/post.service')
    .then(({ refreshShowcasesForUserModels }) => refreshShowcasesForUserModels(userId))
    .catch(handleLogError);
}

/**
 * A ban deletes the user's links. For a user named on a CSAM report, or with `alwaysArchive`, the
 * profile and links are archived first; if that fails the links are kept and the ban still stands.
 */
async function deleteBannedUserLinks({
  userId,
  actorId,
  archive = async (snapshot) =>
    (await import('~/server/services/csam.service-new')).archiveUserProfile(snapshot),
  alwaysArchive,
}: {
  userId: number;
  actorId: number;
  archive?: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
  alwaysArchive?: boolean;
}) {
  try {
    await archiveProfileBeforeModeratorChange({
      userId,
      actorId,
      fields: ['links'],
      archive,
      alwaysArchive,
    });
  } catch (error) {
    // The links stay as evidence; public link reads already skip a banned user's.
    logToAxiom({
      type: 'error',
      name: 'ban-user-archive-profile',
      userId,
      message: (error as Error).message,
      error,
    });
    await notifyModAlert(
      'Ban kept profile links: archive failed',
      `User ${userId} is banned, but archiving their profile failed, so their links were kept (hidden from public pages). Archive and remove them once the archive works again.`
    ).catch(handleLogError);
    return;
  }
  await dbWrite.userLink.deleteMany({ where: { userId } }).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'ban-user-delete-user-links',
      message: (error as Error).message,
    })
  );
}

async function unchangedUser(id: number) {
  // primary: the caller decided "no change" from the primary, so the returned row must too.
  const current = await dbWrite.user.findUniqueOrThrow({
    where: { id },
    omit: { subscriptionId: true },
  });
  return { ...current, changed: false as const };
}

export const toggleBan = async ({
  id,
  reasonCode,
  detailsInternal,
  detailsExternal,
  userId,
  isModerator,
  force,
  removeMedia,
  removeModels,
  removeComments,
  mediaBlockedByCaller,
  keepProfileLinks,
  archiveProfile,
  alwaysArchiveProfile,
  onlyBan,
  banActivity,
  setTo,
}: ToggleBanUser & {
  userId: number;
  isModerator?: boolean;
  force?: boolean;
  /** Server-only, never in the input schema: the caller blocks the media itself, more strictly. */
  mediaBlockedByCaller?: boolean;
  /** Server-only: a ban an unban may need to undo leaves the profile links, which no unban restores. */
  keepProfileLinks?: boolean;
  /** Server-only: stores the profile and links before they are deleted; defaults to `archiveUserProfile`. */
  archiveProfile?: (snapshot: ProfileClearSnapshot) => Promise<unknown>;
  /** Server-only: archive the profile and links even when the user is not named on a CSAM report. */
  alwaysArchiveProfile?: boolean;
  /**
   * Server-only: never lifts a ban. Throws on an account that is already banned rather than
   * unbanning it, or replacing a ban that lands before the write.
   */
  onlyBan?: boolean;
  /** Server-only, with `onlyBan`: a `user` ModActivity written in the same transaction as the ban. */
  banActivity?: string;
}) => {
  // Get user with username for search index deletion
  const select = { bannedAt: true, username: true, email: true } as const;
  // The primary decides the direction: a replica behind the last ban or unban would reverse it, or
  // ban twice and run the ban's side effects again.
  const user = await dbWrite.user.findUnique({ where: { id }, select });
  if (!user) throw throwNotFoundError(`No user with id ${id}`);
  if (onlyBan && user.bannedAt) throw new AlreadyBannedError(id);
  if (setTo === !!user.bannedAt) return unchangedUser(id);

  const bannedAt = force ? null : user.bannedAt;
  // Never banned; an unban stays open so a ban from before this guard can still be lifted.
  if (!bannedAt && isFeedbackCaptureOwner(id))
    throw throwBadRequestError(FEEDBACK_CAPTURE_OWNER_REFUSAL);

  const updatedUser = await dbWrite.$transaction(async (tx) => {
    // Only the meta comes from under the lock; the direction is the read above.
    await lockUserRow(tx, id);
    const locked = await tx.user.findUnique({ where: { id }, select: { meta: true } });
    if (!locked) throw throwNotFoundError(`No user with id ${id}`);
    const userMeta = (locked.meta ?? {}) as UserMeta;
    const meta = bannedAt
      ? { ...userMeta, banDetails: undefined }
      : {
          ...userMeta,
          banDetails: { reasonCode, detailsInternal, detailsExternal },
          tokenRevocation: undefined,
        };
    const data = { bannedAt: bannedAt ? null : new Date(), meta };
    if (!onlyBan) return tx.user.update({ where: { id }, data, omit: { subscriptionId: true } });

    const { count } = await tx.user.updateMany({ where: { id, bannedAt: null }, data });
    if (!count) throw new AlreadyBannedError(id);
    if (banActivity) {
      await tx.modActivity.create({
        data: { userId, entityType: 'user', entityId: id, activity: banActivity },
      });
    }
    return tx.user.findUniqueOrThrow({ where: { id }, omit: { subscriptionId: true } });
  });
  if (!onlyBan) userUpdateCounter?.inc({ location: 'user.service:updateUserById:toggleBan' });
  await import('~/server/services/cdn-access.service')
    .then(({ queueOwnerBanAccess }) => queueOwnerBanAccess(id))
    .catch((error: Error) =>
      logToAxiom({
        type: 'error',
        name: 'toggle-ban-queue-cdn-access',
        userId: id,
        message: error.message,
      })
    );
  void syncOwnerEventHats(id);
  void syncEventRosterMember(id);
  void (bannedAt ? onStorySparkPostsRestored : onStorySparkPostsHidden)({ authorId: id });
  const { afterAccountBanChanged } = await import('~/server/services/account-standing.service');
  await afterAccountBanChanged(id);
  const { bustVersionShowcasesForUser } = await import(
    '~/server/services/version-showcase.service'
  );
  await bustVersionShowcasesForUser(id).catch(() => null);
  // The creator card carries the links, which public reads drop for a banned user.
  await bustUserCreator(id, { usernames: user.username ? [user.username] : [] }).catch(
    handleLogError
  );

  // The ban has committed: a throw here would skip every step below and fail an action that took.
  await invalidateSession(id, 'ban').catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'ban-user-invalidate-session',
      userId: id,
      message: (error as Error).message,
      error,
    })
  );

  if (!bannedAt) {
    // Ahead of the slow cleanup below: until this lands, their API keys still generate.
    await revokeUserTokens(id);

    // Run cleanup operations in parallel groups
    // Group A: DB-heavy operations (run together)
    // Group B: External API operations (run together)
    // Unpublishing models defaults ON for every ban (historical behavior); a
    // moderator can opt out per-ban. Only `removeModels === false` skips it.
    const shouldRemoveModels = removeModels !== false;

    await Promise.all([
      // Group A: Bulk unpublish models and handle bids
      shouldRemoveModels
        ? bulkUnpublishModelsForBannedUser({ odRef: id, odRefuserId: userId }).catch((error) => {
            logToAxiom({
              type: 'error',
              name: 'ban-user-bulk-unpublish',
              message: error.message,
              error,
            });
          })
        : Promise.resolve(),
      shouldRemoveModels
        ? unpublishModel3DsOfBannedUser({ userId: id, actorId: userId }).catch((error) => {
            logToAxiom({
              type: 'error',
              name: 'ban-user-unpublish-model3d',
              message: error.message,
              error,
            });
          })
        : Promise.resolve(),

      // Wipe public-profile UserLink rows so banned users' off-site links
      // disappear immediately (replaces a manual Retool DELETE step).
      keepProfileLinks
        ? Promise.resolve()
        : deleteBannedUserLinks({
            userId: id,
            actorId: userId,
            archive: archiveProfile,
            alwaysArchive: alwaysArchiveProfile,
          }),

      // Revoke every live App Block instance of every block this user PUBLISHES.
      // `invalidateSession` above ends their own browser sessions; it does not touch
      // a block token, which is a separate RS256 JWT the runtime guards check against
      // a per-instance Redis marker. Without this the tokens their blocks already hold
      // keep authenticating against the REST and tRPC bridges until natural `exp` —
      // 900s by default, 14400s for a `dev` token. See the writer's own docblock for
      // what is and is not in that set (owner only, not seated collaborators).
      //
      // Isolated like every other leg of this fan-out: the marker write must never be
      // able to fail the ban. `revokeInstance` already swallows Redis errors; this
      // catch covers the DB read in front of it.
      revokeBlockInstancesForPublisher({ userId: id })
        .then((revoked) =>
          logToAxiom({
            type: 'info',
            name: 'ban-user-revoke-block-instances',
            message: `revoked ${revoked} block instance(s) for banned publisher ${id}`,
          })
        )
        .catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'ban-user-revoke-block-instances',
            message: (error as Error).message,
            error,
          })
        ),

      // Take away their git access to App Blocks SOURCE repos (`civitai-apps-src/<slug>`): the
      // collaborator rows of every repo they own or hold a seat on. Credential hand-outs already
      // refuse a banned account; this removes the rows a token they already hold would use.
      // Isolated like every other leg: it must never fail the ban.
      import('~/server/services/blocks/app-source-repo.service')
        .then(({ revokeSourceRepoAccessForUser }) => revokeSourceRepoAccessForUser(id))
        .catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'ban-user-revoke-source-repos',
            message: (error as Error).message,
          })
        ),

      // The source views they published (`app-source-publish.service`) come down, and their
      // listings' Source links are cleared. Isolated like every other leg.
      import('~/server/services/blocks/app-source-publish.service')
        .then(({ unpublishSourcesForUser }) => unpublishSourcesForUser(id))
        .catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'ban-user-unpublish-sources',
            message: (error as Error).message,
          })
        ),

      // Their OAuth apps and app access: see ban-access-cleanup.service.ts.
      disableOauthForBannedUser(id)
        .then(({ disabled, flagged, consents }) =>
          logToAxiom({
            type: 'info',
            name: 'ban-user-disable-oauth',
            message: `disabled ${disabled.length} self-only oauth client(s), flagged ${flagged.length} for review and deleted ${consents} consent(s) for banned user ${id}`,
          })
        )
        .catch((error) =>
          logToAxiom({
            type: 'error',
            name: 'ban-user-disable-oauth',
            message: (error as Error).message,
          })
        ),

      revokeAppAccessForBannedUser({ userId: id, actorId: userId }).catch((error) =>
        logToAxiom({
          type: 'error',
          name: 'ban-user-revoke-app-access',
          message: (error as Error).message,
        })
      ),

      // Group B: External operations (subscription + search indexes)
      Promise.all([
        // Stop the recurring membership from auto-renewing while banned. Cancel
        // at period end so the charge stops but the action is reversible if the
        // ban is later lifted (see reinstate in the unban branch below).
        cancelSubscription({ userId: id, atPeriodEnd: true }).catch((error) =>
          logToAxiom({ name: 'cancel-stripe-subscription', type: 'error', message: error.message })
        ),

        // Cancel their subscription
        cancelSubscriptionPlan({ userId: id }).catch((error) =>
          logToAxiom({ name: 'cancel-paddle-subscription', type: 'error', message: error.message })
        ),

        // Remove from search indexes (filter-based deletion, no DB queries)
        removeUserContentFromSearchIndex({ userId: id, username: user.username ?? '' }).catch(
          (error) =>
            logToAxiom({
              type: 'error',
              name: 'ban-user-remove-content-search-index',
              message: error.message,
              error,
            })
        ),
      ]),
    ]);

    // Opt-in "remove all images & videos": block (not delete) the banned user's
    // media. Minor-safety bans always remove it, whatever `removeMedia` says.
    // Blocking (Moderated) preserves the 7-day appeal window — the
    // remove-blocked-images job hard-deletes them after that. CSAM semantics
    // stay reserved for the softDeleteUser path.
    const shouldRemoveMedia =
      !mediaBlockedByCaller &&
      (removeMedia === true ||
        (reasonCode !== undefined && banReasonsAlwaysRemovingMedia.includes(reasonCode)));
    if (shouldRemoveMedia) {
      try {
        await blockBannedUserImages(id);
        await refreshProfilePicturesForUsers([id]);
      } catch (error) {
        logToAxiom({
          type: 'error',
          name: 'ban-user-remove-content',
          message: (error as Error).message,
          error,
        });
      }
    }

    // Flagged, not deleted, and the ToS flag rather than `hidden` — `hidden` is a fold any viewer can
    // reopen.
    if (removeComments) {
      await setUserCommentsV3Tos(id).catch((error: Error) =>
        logToAxiom({
          type: 'error',
          name: 'ban-user-remove-comments',
          message: error.message,
          error,
        })
      );
    }

    // The LAST thing the ban branch does. `bannedAt` is written before any of the fan-out above, so a
    // caller polling it is told the ban landed while the model unpublish, media block, comment
    // flagging, index removal and subscription cancels are all still running on the primary — which is
    // how Bulk Ban came to queue a thousand overlapping fan-outs. This is the only signal that means
    // "the expensive half is done", and `banConfirmed` in the moderator app polls it.
    //
    // `jsonb_set` rather than another `updateUserById`: the fan-out takes seconds, and a read-modify-
    // write of `meta` here would clobber anything written to that column in the meantime.
    await dbWrite.$executeRaw`
      UPDATE "User"
      SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{banDetails,completedAt}', to_jsonb(NOW()))
      WHERE id = ${id} AND meta -> 'banDetails' IS NOT NULL
    `;
  } else {
    // Unbanning: reverse the at-period-end cancellation applied on ban, if the
    // membership is still within its paid period.
    await reinstateSubscription({ userId: id }).catch((error) =>
      logToAxiom({ name: 'reinstate-stripe-subscription', type: 'error', message: error.message })
    );

    // A mint in flight when the ban landed can cache its token after the ban dropped it.
    await forgetGenerationToken(id);

    // 🔴 GIVE THE PUBLISHER'S BLOCKS BACK. Without this a lifted ban left every one of
    // their block instances 403ing for up to MAX_BLOCK_TOKEN_LIFETIME_SECONDS — 4h where a
    // dev token is involved — and re-minting did NOT help: `isRevoked` keys on
    // `claims.blockInstanceId`, and every namespace's id is stable across a re-mint, so a
    // fresh token carries the same id the marker names. The only remedy was a moderator
    // deleting Redis keys by hand. (This card's own AC-3 asserted the opposite; it was
    // wrong, and `blocks/publisher-ban-revocation.service.ts` carries the measurement.)
    //
    // Clears the BAN keyspace only — an INSTALL marker from a genuine uninstall or
    // toggle-off is a different key and survives, so lifting a ban cannot silently
    // re-enable an install its own consumer switched off.
    //
    // Isolated for the same reason as the search re-index below: the unban has already
    // committed, and an unguarded throw here would skip the `account-unbanned` email and
    // hand the moderator a 500 for an action that succeeded.
    await clearBlockInstancesForPublisher({ userId: id })
      .then((cleared) =>
        logToAxiom({
          type: 'info',
          name: 'unban-user-clear-block-instances',
          message: `cleared ${cleared} block-instance ban marker(s) for unbanned publisher ${id}`,
        })
      )
      .catch((error) =>
        logToAxiom({
          type: 'error',
          name: 'unban-user-clear-block-instances',
          message: (error as Error).message,
          error,
        })
      );

    // 🔴 Put the account BACK in user search. Ban removes the document, and nothing else ever
    // re-adds it: the incremental sync's range scan keys on `createdAt`, so an existing row is
    // never re-pulled, and the reconciler only deletes. Without this, a lifted ban leaves the
    // account permanently unfindable — a one-way door.
    // Isolated for the same reason as the rename path: the unban has already committed, and an
    // unguarded throw here would skip the `account-unbanned` email below and hand the moderator
    // a 500 for an action that succeeded.
    await usersSearchIndex
      .queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }])
      .catch((error) =>
        logToAxiom({
          type: 'error',
          name: 'unban-user-search-index',
          message: (error as Error).message,
        })
      );
  }

  // Notify the user by email of the ban/unban decision. Skip the admin
  // force-clear/re-ban path (`force`) since that isn't a user-facing decision.
  // Never let an email failure break the ban: isolate in try/catch -> Axiom.
  if (!force && user.email) {
    try {
      if (!bannedAt) {
        // Being banned: the email shows only the sanitized public ban-reason
        // label (never the private label, and never the moderator's free-text
        // `detailsExternal`). Free text is kept in `meta.banDetails` for the
        // appeal/Retool flow but is never emailed — this avoids exposing
        // explicit/targeted prose to the user. The TOS link in the email
        // template provides the policy reference.
        const publicLabel = reasonCode
          ? banReasonDetails[reasonCode]?.publicBanReasonLabel
          : undefined;
        const reason = publicLabel && publicLabel.trim().length > 0 ? publicLabel : undefined;

        await moderationActionEmail.send({
          to: user.email,
          username: user.username ?? 'User',
          kind: 'account-banned',
          reason,
        });
      } else {
        // Being unbanned: ban details are wiped on unban, so send no reason.
        await moderationActionEmail.send({
          to: user.email,
          username: user.username ?? 'User',
          kind: 'account-unbanned',
        });
      }
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'ban-email-failed',
        message: (error as Error).message,
        error,
      });
    }
  }

  return { ...updatedUser, changed: true };
};

export const getBanContentPreview = async ({ userId }: { userId: number }) => {
  const [imageCount, modelCount] = await Promise.all([
    dbRead.image.count({
      where: { userId, ingestion: { not: 'Blocked' } },
    }),
    dbRead.model.count({
      where: {
        userId,
        status: { in: [ModelStatus.Published, ModelStatus.Scheduled] },
      },
    }),
  ]);
  return { imageCount, modelCount };
};

export const toggleUserArticleEngagement = async ({
  type,
  articleId,
  userId,
}: ToggleUserArticleEngagementsInput & { userId: number }) => {
  const articleEngagements = await dbRead.articleEngagement.findMany({
    where: { userId, articleId },
    select: { type: true },
  });

  const exists = !!articleEngagements.find((x) => x.type === type);
  const toDelete: ArticleEngagementType[] = [];

  // if the engagement exists, we only need to remove the existing engagmement
  if (exists) toDelete.push(type);
  // if the engagement doesn't exist, we need to remove mutually exclusive items
  else if (articleEngagements.length) {
    if (
      type === ArticleEngagementType.Favorite &&
      !!articleEngagements.find((x) => x.type === ArticleEngagementType.Hide)
    )
      toDelete.push(ArticleEngagementType.Hide);
    else if (
      type === ArticleEngagementType.Hide &&
      !!articleEngagements.find((x) => x.type === ArticleEngagementType.Favorite)
    )
      toDelete.push(ArticleEngagementType.Favorite);
  }

  // we may need to delete items regardless of whether the current engagement exists
  if (toDelete.length) {
    await dbWrite.articleEngagement.deleteMany({
      where: { userId, articleId, type: { in: toDelete } },
    });
  }

  if (!exists) {
    await dbWrite.articleEngagement.create({ data: { userId, articleId, type } }).catch((error) => {
      // Toggle racing itself → P2002 on the articleEngagement PK. NOTE the PK is
      // (userId, articleId) — it does NOT include `type` — so the dominant case
      // (same-type double-click) is cleanly idempotent, but a concurrent
      // DIFFERENT-type write (Favorite vs Hide) on the same article can also
      // trip this. Either way the row exists and the client re-reads engagement
      // state, so swallowing P2002 is strictly better than a 500.
      if (!isPrismaUniqueViolation(error)) throw error;
    });
  }

  return !exists;
};

export const toggleBookmarkedArticle = async ({
  articleId,
  userId,
  isModerator,
}: {
  articleId: number;
  userId: number;
  isModerator?: boolean;
}) => toggleBookmarked({ entityId: articleId, type: CollectionType.Article, userId, isModerator });

export const toggleBookmarkedSong = ({
  songId,
  setTo,
  userId,
  isModerator,
  ownerView,
}: {
  songId: number;
  setTo?: boolean;
  userId: number;
  isModerator?: boolean;
  ownerView: boolean;
}) =>
  toggleBookmarked({
    entityId: songId,
    type: CollectionType.Music,
    userId,
    isModerator,
    setTo,
    ownerView,
  });

const BOOKMARKED_SONGS_LIMIT = 2000;
/** The newest saved song ids, for the save toggle's state. Never creates the collection. */
export const getUserBookmarkedSongs = async ({ userId }: { userId: number }) => {
  const collection = await dbRead.collection.findFirst({
    where: { userId, type: CollectionType.Music, mode: CollectionMode.Bookmark },
    select: { id: true },
  });
  if (!collection) return [];

  const items = await dbRead.collectionItem.findMany({
    where: { collectionId: collection.id },
    select: { imageId: true },
    orderBy: { id: 'desc' },
    take: BOOKMARKED_SONGS_LIMIT,
  });
  return items.map(({ imageId }) => imageId).filter(isDefined);
};

// TODO(model3d-workstream-E): wire CollectionType.Model3D through bookmark + metrics flow
//   once model3dMetrics exists. For now Model3D bookmarks short-circuit before reaching
//   these maps (see toggleBookmarked below).
const likedModelsCollection = {
  name: 'Liked Models',
  description: 'Your liked models will appear in this collection.',
};
const likedSongsCollection = {
  name: 'Liked Songs',
  description: 'Your liked songs will appear in this collection.',
};
const bookmarkCollectionText = (type: CollectionType) => {
  switch (type) {
    case CollectionType.Article:
      return {
        name: 'Bookmarked Articles',
        description: 'Your bookmarked articles will appear in this collection.',
      };
    case CollectionType.Model:
      return likedModelsCollection;
    case CollectionType.Music:
      return likedSongsCollection;
    default:
      return {
        name: `Bookmarked ${type}`,
        description: `Your bookmarked ${type.toLowerCase()} will appear in this collection.`,
      };
  }
};
const collectionEntityProps: Partial<Record<CollectionType, string>> = {
  [CollectionType.Article]: 'articleId',
  [CollectionType.Model]: 'modelId',
  [CollectionType.Image]: 'imageId',
  [CollectionType.Post]: 'postId',
  [CollectionType.Music]: 'imageId',
};
// Image intentionally absent: its metrics are ClickHouse-owned (the legacy PG
// ImageMetric processor was retired), so image bookmarks skip the PG queueUpdate.
// A function, not a module-level map: ~/server/metrics reaches this file again through the
// image.service import cycle, so at load time it can still be half-initialised. A process that
// imports image.service or post.service first crashed here.
const collectionEntityMetrics = (type: CollectionType): typeof articleMetrics | undefined =>
  ((
    {
      [CollectionType.Article]: articleMetrics,
      // Model collectedCount is its own job; modelMetrics' queue never reached it.
      [CollectionType.Model]: modelCollectionMetrics,
      [CollectionType.Post]: postMetrics,
    } as Partial<Record<CollectionType, typeof articleMetrics>>
  )[type]);
/** The user's bookmark collection of `type`, created if missing. Reads and writes the primary. */
export const ensureBookmarkCollection = async ({
  userId,
  type,
}: {
  userId: number;
  type: CollectionType;
}) => {
  const where = { userId, type, mode: CollectionMode.Bookmark };
  const existing = await dbWrite.collection.findFirst({ where });
  if (existing) return existing;
  // Race #1: the bookmark collection is guarded by a prod-only partial unique index
  // `User_bookmark_collection UNIQUE (userId, type, mode) WHERE mode='Bookmark'` (NOT in the
  // Prisma schema). Two concurrent creates can both see null → loser hits P2002.
  // Prisma `upsert` can't target a partial WHERE index, so create-then-refetch on the conflict.
  const collection =
    (await dbWrite.collection
      .create({
        data: { userId, type, mode: CollectionMode.Bookmark, ...bookmarkCollectionText(type) },
      })
      .catch((e) => {
        if (!isPrismaUniqueViolation(e)) throw e;
        return null; // lost the create race — fall through to re-fetch
      })) ?? (await dbWrite.collection.findFirst({ where }));
  if (!collection)
    throw new Error('ensureBookmarkCollection: bookmark collection missing after create race');
  return collection;
};

export const toggleBookmarked = async ({
  entityId,
  type,
  userId,
  isModerator,
  setTo,
  ownerView = false,
}: {
  entityId: number;
  type: CollectionType;
  userId: number;
  isModerator?: boolean;
  setTo?: boolean;
  /** `credentialViews(ctx).asOwner`, for `assertCollectionItemsVisibleToViewer`. */
  ownerView?: boolean;
}) => {
  if (type === CollectionType.Music) {
    if ((await imageCollectionType(entityId)) !== CollectionType.Music)
      throw throwBadRequestError('Only songs can be saved to Liked Songs');
  }
  const collection = await ensureBookmarkCollection({ userId, type });

  const entityProp = collectionEntityProps[type];
  const metricsEngine = collectionEntityMetrics(type);
  if (!entityProp) {
    // TODO(model3d-workstream-E): Model3D bookmarks land here until model3dMetrics ships.
    throw new Error(`toggleBookmarked: no bookmark route for CollectionType.${type}`);
  }
  const collectionItem = await dbWrite.collectionItem.findFirst({
    where: {
      [entityProp]: entityId,
      collectionId: collection.id,
    },
  });

  const exists = collectionItem;

  // if the engagement exists, we only need to remove the existing engagmement
  if (exists && setTo !== true) {
    // Race #3: concurrent un-bookmarks both read the same row then both delete it → loser hits
    // P2025 ("record not found"). `deleteMany` returns {count} and never throws on zero rows, so
    // it's fully idempotent — no try/catch needed.
    await dbWrite.collectionItem.deleteMany({
      where: {
        id: collectionItem.id,
      },
    });
    metricsEngine?.queueUpdate(entityId);
  } else if (!exists && setTo !== false) {
    await assertCollectionItemsVisibleToViewer({
      itemKey: entityProp as CollectionItemKey,
      ids: [entityId],
      userId,
      isModerator,
      ownerView,
    });
    // Race #2: the collection item is guarded by prod-only partial unique indexes
    // (`CollectionItem_model UNIQUE (collectionId, modelId) WHERE modelId IS NOT NULL`, and the
    // analogous image/post/article indexes — NOT in the Prisma schema). Concurrent bookmarks both
    // see no row and both create → loser hits P2002. `createMany({ skipDuplicates: true })` emits
    // ON CONFLICT DO NOTHING, so the race resolves at the DB with no throw. The return value isn't
    // used (the function returns `!exists`).
    await dbWrite.collectionItem.createMany({
      // addedById is what the CDC handler attributes the collectedCount event to; without it the
      // event is dropped and the bookmark never counts.
      data: [{ collectionId: collection.id, [entityProp]: entityId, addedById: userId }],
      skipDuplicates: true,
    });
  }

  return !exists;
};
// #endregion

// #region [review]
export async function toggleReview({
  modelId,
  userId,
  modelVersionId,
  setTo,
}: {
  modelId: number;
  userId: number;
  modelVersionId?: number;
  setTo?: boolean;
}) {
  const review = await dbRead.resourceReview.findFirst({
    where: { modelId, modelVersionId, userId },
    select: { id: true, recommended: true, modelVersionId: true },
  });
  setTo ??= review ? false : true;

  if (setTo === false) {
    const doomed = Prisma.sql`SELECT r.id FROM "ResourceReview" r
      WHERE r."modelId" = ${modelId} AND r."userId" = ${userId}
      ${
        modelVersionId !== undefined
          ? Prisma.sql`AND r."modelVersionId" = ${modelVersionId}`
          : Prisma.empty
      }`;
    await dbWrite.$executeRaw`DELETE FROM "ResourceReview" WHERE id IN (${doomed})`;
    modelMetrics.queueUpdate(modelId);
    // Use the actual modelVersionId from the existing review row when input was
    // undefined. If the user had reviews on multiple versions (rare — typically
    // 1 review per user per model), only the first row's version tag gets busted
    // and the rest fall back to the 1h TTL.
    await bustRatingTotalsCache({
      modelId,
      modelVersionId: modelVersionId ?? review?.modelVersionId,
    }).catch(() => undefined);
  } else {
    if (review) {
      if (setTo !== review.recommended) {
        await dbWrite.resourceReview.update({
          where: { id: review.id },
          data: { recommended: setTo },
        });
        await bustRatingTotalsCache({
          modelId,
          modelVersionId: review.modelVersionId,
        }).catch(() => undefined);
      }
    } else {
      if (!modelVersionId) {
        const latestVersion = await dbRead.modelVersion.findFirst({
          where: { modelId, status: 'Published' },
          orderBy: { index: 'asc' },
          select: { id: true },
        });
        modelVersionId = latestVersion?.id;
        if (!modelVersionId) throw throwNotFoundError('No published model versions found');
      }

      await dbWrite.resourceReview.create({
        data: {
          modelId,
          modelVersionId,
          userId,
          recommended: setTo,
          rating: setTo ? 5 : 1,
        },
      });
      await bustRatingTotalsCache({ modelId, modelVersionId }).catch(() => undefined);
      // Can be the owner's first review received.
      try {
        await refreshHasReceivedReviewsForModels([modelId]);
      } catch {
        // best-effort
      }
    }
  }

  await preventReplicationLag('resourceReview', userId);
  void onModelReviewsChanged([{ modelId, userId }]);

  return setTo;
}

// #endregion

//#region [bounty engagement]
export const getUserBountyEngagements = async ({ userId }: { userId: number }) => {
  const engagements = await dbRead.bountyEngagement.findMany({
    where: { userId },
    select: { bountyId: true, type: true },
  });

  return engagements.reduce<Partial<Record<BountyEngagementType, number[]>>>(
    (acc, { bountyId, type }) => ({ ...acc, [type]: [...(acc[type] ?? []), bountyId] }),
    {}
  );
};

export const toggleUserBountyEngagement = async ({
  type,
  bountyId,
  userId,
}: ToggleUserBountyEngagementsInput & { userId: number }) => {
  const engagement = await dbRead.bountyEngagement.findUnique({
    where: { type_bountyId_userId: { userId, bountyId, type } },
    select: { type: true },
  });

  if (!engagement) {
    await dbWrite.bountyEngagement.create({ data: { userId, bountyId, type } }).catch((error) => {
      // Toggle racing itself → P2002 on the (type, bountyId, userId) PK. The
      // engagement already exists — idempotent, so return true (toggled on)
      // instead of bubbling a 500.
      if (!isPrismaUniqueViolation(error)) throw error;
    });
    return true;
  } else {
    await dbWrite.bountyEngagement.delete({
      where: { type_bountyId_userId: { userId, bountyId, type } },
    });
    return false;
  }
};
//#endregion

// #region [user referrals]
export const userByReferralCode = async ({ userReferralCode }: UserByReferralCodeSchema) => {
  const referralCode = await dbRead.userReferralCode.findFirst({
    where: { code: userReferralCode, deletedAt: null },
    select: {
      userId: true,
      user: {
        select: userWithCosmeticsSelect,
      },
    },
  });

  if (!referralCode) {
    throw throwBadRequestError('Referral code is not valid');
  }

  return referralCode.user;
};
// #endregion

export const createUserReferral = async ({
  id,
  userReferralCode,
  source,
  landingPage,
  loginRedirectReason,
  ip,
}: {
  id: number;
  userReferralCode?: string;
  source?: string;
  landingPage?: string;
  loginRedirectReason?: string;
  ip?: string;
}) => {
  const findArgs = {
    where: { id },
    select: { id: true, referral: { select: { id: true, userReferralCodeId: true } } },
  } as const;
  const user = await dbRead.user.findUniqueOrThrow(findArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'user', caller: 'createUserReferral' });
    return dbWrite.user.findUniqueOrThrow(findArgs);
  });

  if (!!user.referral?.userReferralCodeId || (!!user.referral && !userReferralCode)) {
    return;
  }

  const applyRewards = async ({
    refereeId,
    referrerId,
  }: {
    refereeId: number;
    referrerId: number;
  }) => {
    // await refereeCreatedReward.apply({ refereeId, referrerId }, ip);
    // await userReferredReward.apply({ refereeId, referrerId }, ip);
  };

  if (userReferralCode || source || landingPage || loginRedirectReason) {
    // Confirm userReferralCode is valid. Use the primary so a referral code
    // that was generated moments ago (e.g. fresh signup landing on a friend's
    // profile) isn't missed by replica lag.
    const referralCode = !!userReferralCode
      ? await dbWrite.userReferralCode.findFirst({
          where: { code: userReferralCode, deletedAt: null },
        })
      : null;

    if (!referralCode && !source && !landingPage && !loginRedirectReason) {
      return;
    }

    if (user.referral && referralCode && !user.referral.userReferralCodeId) {
      // Allow to update a referral with a user-referral-code:
      await dbWrite.userReferral.update({
        where: { id: user.referral.id },
        data: { userReferralCodeId: referralCode.id },
      });

      await applyRewards({
        refereeId: id,
        referrerId: referralCode.userId,
      }).catch(handleLogError);
    } else if (!user.referral) {
      // Create new referral. Two parallel calls (e.g. an onboarding submit
      // racing with a redirect retry) could both pass the existing-check
      // above and trip the unique(userId) constraint here. Catch the
      // collision and treat it as success — the row is in place either way.
      let createdReferral = true;
      try {
        await dbWrite.userReferral.create({
          data: {
            userId: id,
            source,
            landingPage,
            loginRedirectReason,
            userReferralCodeId: referralCode?.id ?? undefined,
          },
        });
      } catch (err) {
        if (
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          (err as { code?: string }).code === 'P2002'
        ) {
          createdReferral = false;
        } else {
          throw err;
        }
      }

      if (createdReferral && referralCode?.id) {
        await applyRewards({
          refereeId: id,
          referrerId: referralCode.userId,
        }).catch(handleLogError);
      }
    }
  }
};

const cosmeticGrantSelect = {
  id: true,
  availableStart: true,
  availableEnd: true,
  source: true,
} satisfies Prisma.CosmeticSelect;

export const claimCosmetic = async ({ id, userId }: { id: number; userId: number }) => {
  const cosmetic = await dbRead.cosmetic.findUnique({
    where: { id, source: CosmeticSource.Claim },
    select: cosmeticGrantSelect,
  });
  if (!cosmetic) return null;
  if (!(await isCosmeticAvailable(cosmetic.id, userId))) return null;

  await grantCosmetic({ cosmeticId: cosmetic.id, userId });
  return cosmetic;
};

// Server-side award paths only; never expose through a router.
export const awardTrophyCosmetic = async ({ id, userId }: { id: number; userId: number }) => {
  const cosmetic = await dbRead.cosmetic.findUnique({
    where: { id, source: CosmeticSource.Trophy },
    select: cosmeticGrantSelect,
  });
  if (!cosmetic) return null;

  await grantCosmetic({ cosmeticId: cosmetic.id, userId });
  return cosmetic;
};

async function grantCosmetic({ cosmeticId, userId }: { cosmeticId: number; userId: number }) {
  const userCosmetic = await dbRead.userCosmetic.findFirst({
    where: { userId, cosmeticId },
  });
  if (userCosmetic) throw throwConflictError('You already have this cosmetic');

  await dbWrite.userCosmetic.create({
    data: { userId, cosmeticId },
  });
  await refreshOwnedStickerCache([userId]);

  await usersSearchIndex.queueUpdate([{ id: userId, action: SearchIndexUpdateQueueAction.Update }]);
}

export async function cosmeticStatus({ id, userId }: { id: number; userId: number }) {
  let available = true;
  const userCosmetic = await dbWrite.userCosmetic.findFirst({
    where: { userId, cosmeticId: id },
    select: { obtainedAt: true, equippedAt: true, data: true },
  });

  // If the user doesn't have the cosmetic, check if it's available
  if (!userCosmetic) available = await isCosmeticAvailable(id, userId);

  return {
    available,
    obtained: !!userCosmetic,
    equipped: !!userCosmetic?.equippedAt,
    data: (userCosmetic?.data ?? {}) as Record<string, unknown>,
  };
}

/** The user may not equip this cosmetic, and asking again will not change that. */
export class CosmeticEquipRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CosmeticEquipRefusedError';
  }
}

export async function equipCosmetic({
  cosmeticId,
  userId,
  readOwnershipFromPrimary = false,
}: {
  cosmeticId: number | number[];
  userId: number;
  /** For a caller that equips right after granting: the replica may not have the grant yet. */
  readOwnershipFromPrimary?: boolean;
}) {
  if (!Array.isArray(cosmeticId)) cosmeticId = [cosmeticId];
  if (!cosmeticId.length) return;

  const readOwnership = (db: typeof dbRead) =>
    db.userCosmetic.findMany({
      where: { userId, cosmeticId: { in: cosmeticId } },
      select: {
        cosmeticId: true,
        obtainedAt: true,
        cosmetic: { select: { type: true, data: true } },
      },
    });
  let userCosmetics = await readOwnership(readOwnershipFromPrimary ? dbWrite : dbRead);
  const ownedIds = new Set(userCosmetics.map((x) => x.cosmeticId));
  const unownedIds = cosmeticId.filter((id) => !ownedIds.has(id));
  if (unownedIds.length) {
    // primary: the grant is written there and ownership re-read from it straight after.
    const granted = await grantDefaultCosmetics({ db: dbWrite, userId, cosmeticIds: unownedIds });
    if (granted.length) userCosmetics = await readOwnership(dbWrite);
  }
  if (!userCosmetics.length) throw new CosmeticEquipRefusedError("You don't have that cosmetic");
  // An event decoration is placed on content, never worn by the user: equipped here it would show
  // on every user-level read, none of which applies the event's preview gate.
  if (userCosmetics.some((x) => isEventDecorationData(x.cosmetic.data)))
    throw new CosmeticEquipRefusedError('Event decorations are placed on content, not equipped');

  const types = [...new Set(userCosmetics.map((x) => x.cosmetic.type))];
  // Stickers are owned, not equipped — everything you own is already in the
  // picker, so equipping has nothing to mean. Guarded here and not only in the
  // UI so an equipped sticker can't exist for the buckets to have to explain.
  if (types.includes(CosmeticType.Sticker))
    throw new CosmeticEquipRefusedError('Stickers cannot be equipped');
  if ((await getWithheldCosmeticIds(cosmeticId, dbWrite)).size)
    throw throwBadRequestError(WITHHELD_COSMETIC_ERROR);

  await dbWrite.$transaction([
    dbWrite.userCosmetic.updateMany({
      where: { userId, equippedAt: { not: null }, cosmetic: { type: { in: types } } },
      data: { equippedAt: null },
    }),
    dbWrite.userCosmetic.updateMany({
      where: { userId, cosmeticId: { in: cosmeticId } },
      data: { equippedAt: new Date() },
    }),
  ]);
  await refuseIfWithheldAfterEquip(cosmeticId);

  // Clear cache
  await deleteUserCosmeticCache(userId);
  await queueWornCosmeticsUpdate([userId]);
}

export async function unequipCosmeticByType({
  type,
  userId,
}: {
  type: CosmeticType;
  userId: number;
}) {
  await dbWrite.userCosmetic.updateMany({
    where: { userId, cosmetic: { type }, equippedAt: { not: null } },
    data: { equippedAt: null },
  });
  await deleteUserCosmeticCache(userId);
  await queueWornCosmeticsUpdate([userId]);
}

export const getUserBookmarkCollections = async ({ userId }: { userId: number }) => {
  const collections = await dbRead.collection.findMany({
    where: { userId, mode: CollectionMode.Bookmark },
  });
  const missing = (type: CollectionType) => !collections.some((x) => x.type === type);

  for (const type of [CollectionType.Article, CollectionType.Model])
    if (missing(type)) collections.push(await ensureBookmarkCollection({ userId, type }));

  if (missing(CollectionType.Music)) {
    try {
      collections.push(await ensureBookmarkCollection({ userId, type: CollectionType.Music }));
    } catch (e) {
      logToAxiom({
        name: 'liked-songs',
        type: 'error',
        message: 'Failed to create Liked Songs',
        userId,
        error: safeError(e),
      });
    }
  }

  return collections;
};

export const getUserPurchasedRewards = async ({ userId }: { userId: number }) => {
  const purchases = await dbRead.userPurchasedRewards.findMany({
    where: { userId },
    select: {
      code: true,
      meta: true,
      purchasableReward: {
        select: purchasableRewardDetails,
      },
    },
  });
  const strangerCover = await strangerCoverPicker(
    purchases.map((purchase) => purchase.purchasableReward?.coverImage)
  );
  return purchases.map(({ purchasableReward: reward, ...purchase }) => ({
    ...purchase,
    purchasableReward: reward && {
      ...reward,
      coverImage: strangerCover(reward.coverImage),
    },
  }));
};

export async function amIBlockedByUser({
  userId,
  targetUserId,
  confirmOnPrimary = false,
}: {
  userId: number;
  targetUserId?: number;
  /**
   * Write gates (comment and reaction via throwIfBlockedByOwners, tip, challenge entry, and
   * the prompt-provenance mint) pass true: when the cache says "not blocked", confirm
   * against the primary. A cache entry can miss a block that just
   * landed (see the comment below), and a write path must not let a blocked user
   * through for that window. Page views leave it off and stay cache-only.
   */
  confirmOnPrimary?: boolean;
}) {
  if (!targetUserId) return false;
  if (targetUserId === userId) return false;

  // For page views the cache is the answer. `BlockedByUsers` is invalidated for the blocked
  // user by the only writer that creates a Block (`toggleBlockUser`), refills from the
  // primary, and its hash carries a TTL as a backstop. There used to be a per-request
  // `userEngagement` lookup here on every cache miss; it ran on every logged-in detail view
  // and only caught a missed invalidation, which on a page view now persists until the
  // hash TTL instead. The remaining window: a refill that read before the block committed
  // and wrote after the invalidation.
  const cachedBlockedBy = await BlockedByUsers.getCached({ userId });
  if (cachedBlockedBy.some((user) => user.id === targetUserId)) return true;
  if (!confirmOnPrimary) return false;

  const engagement = await dbWrite.userEngagement.findFirst({
    where: { userId: targetUserId, targetUserId: userId, type: 'Block' },
    select: { userId: true },
  });
  return !!engagement;
}

export async function requestAdToken({ userId }: { userId: number }) {
  const expiresAt = dayjs.utc().add(1, 'day').toDate();

  const key = generateKey();
  const token = generateSecretHash(key);

  await dbWrite.adToken.create({ data: { userId, expiresAt, token } });

  return key;
}

export async function updateContentSettings({
  userId,
  blurNsfw,
  showNsfw,
  browsingLevel,
  autoplayGifs,
  ...data
}: UpdateContentSettingsInput & { userId: number }) {
  try {
    // Settings first: if the column write below then fails, the level did not change and the
    // only loss is the retired red copy. The other order could commit a new level while
    // leaving that copy for the one-off fold to apply over it.
    if (Object.keys(data).length > 0 || browsingLevel !== undefined) {
      // `removeEmpty` drops an empty list, so clearing the preference removes the key instead.
      const remove = [
        ...(browsingLevel !== undefined ? ['redBrowsingLevel'] : []),
        ...(data.preferredBaseModels?.length === 0 ? ['preferredBaseModels'] : []),
      ];
      // Only the keys this call is changing. Re-reading the blob and writing it back
      // would restore every other key to the value it held at read time, discarding a
      // concurrent write to any of them (notice dismissals, feature toggles, …).
      await patchUserSettings(userId, {
        set: removeEmpty(data),
        // A level set now supersedes any retired red-domain copy, so the one-off fold of those
        // copies into the column never applies a stale value over it.
        ...(remove.length ? { remove } : {}),
        location: 'user.service:updateContentSettings',
      });
    }
    if (
      blurNsfw !== undefined ||
      showNsfw !== undefined ||
      browsingLevel !== undefined ||
      autoplayGifs !== undefined
    ) {
      await dbWrite.user.update({
        where: { id: userId },
        data: { blurNsfw, showNsfw, browsingLevel, autoplayGifs },
      });
      userUpdateCounter?.inc({ location: 'user.service:updateUserContentSettings' });
      await userSettingsCache().bust([userId]);
    }
  } finally {
    // Also when a later write throws: an earlier one may already have committed, and the
    // cached session must not keep serving the old value for its whole lifetime.
    //
    // Await so the refresh marker is set in Redis before this mutation returns.
    // Otherwise the fire-and-forget can race the next API call / session read
    // and hand back a stale session.user, which then overrides the user's
    // toggle client-side via BrowserSettingsProvider's smart-merge.
    await refreshSession(userId, { caller: 'profile' }).catch((err) => {
      console.error('Failed to refresh session for user', userId, err);
    });
  }
}

// #region [user settings]
// User-level content preference columns that we cache alongside the settings
// JSON so the client can patch them in one place (see getUserContentSettings).
// Public type `UserContentSettings` lives in `~/server/schema/user.schema` so
// client code can import it without dragging the service module into the
// browser bundle.
type CachedUserSettings = UserSettingsSchema & {
  userId: number;
  showNsfw: boolean;
  blurNsfw: boolean;
  autoplayGifs: boolean | null;
};

/** A stored `settings` value that is a JSON object (not null, not an array, not a scalar). */
function isPlainSettingsObject(value: unknown): value is UserSettingsSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Built on first USE, not on import. A module-scope createCachedObject() runs during module
// evaluation, so any suite that wholesale-mocks `~/server/utils/cache-helpers` or
// `~/server/redis/client` and merely reaches this service transitively fails at COLLECTION —
// before a single test runs, with nothing in the failing suite naming this file.
function createUserSettingsCache() {
  return createCachedObject<CachedUserSettings>({
    key: REDIS_KEYS.USER.SETTINGS,
    idKey: 'userId',
    ttl: CacheTTL.hour * 4,
    staleWhileRevalidate: false,
    // The bust window keeps a replica read from being re-cached; this lookup reads the primary, so
    // a longer window would only add uncached primary reads. 1 is the minimum (it is the marker's EX).
    debounceTime: 1,
    lookupFn: async (ids) => {
      const rows = await dbWrite.$queryRaw<
        {
          id: number;
          settings: UserSettingsSchema | null;
          showNsfw: boolean;
          blurNsfw: boolean;
          autoplayGifs: boolean | null;
        }[]
      >`
    SELECT id, settings, "showNsfw", "blurNsfw", "autoplayGifs"
    FROM "User"
    WHERE id IN (${Prisma.join(ids)})
  `;
      return Object.fromEntries(
        rows.map((x) => [
          x.id,
          {
            userId: x.id,
            // Spread only a plain object. Nothing enforces a shape on the JSON column, and
            // spreading an array yields `"0"`, `"1"`, … keys — fed back into a write, that
            // nests each copy of the blob inside the next.
            ...(isPlainSettingsObject(x.settings) ? x.settings : {}),
            showNsfw: x.showNsfw,
            blurNsfw: x.blurNsfw,
            autoplayGifs: x.autoplayGifs,
          },
        ])
      );
    },
  });
}

let userSettingsCacheInstance: ReturnType<typeof createUserSettingsCache> | undefined;
function userSettingsCache() {
  return (userSettingsCacheInstance ??= createUserSettingsCache());
}

/**
 * JSON-settings-only view, without the User-column fields.
 *
 * 🔴 Redis-backed (4h TTL) and READ-ONLY as far as writers are concerned. No caller may
 * read this and write the result back — that read-modify-write is the lost-update bug
 * `patchUserSettings` exists to remove, and the cache makes its window the TTL rather
 * than a few milliseconds. Read it to DECIDE something (a toggle's next value, whether a
 * value changed); never to build a write payload. Do not call it inside a transaction
 * either: it is a Redis round trip on the transaction's clock.
 */
export async function getUserSettings(id: number): Promise<UserSettingsSchema> {
  const result = await userSettingsCache().fetch([id]);
  const raw = result[id];
  if (!raw) return {};
  const { userId, showNsfw, blurNsfw, autoplayGifs, ...settings } = raw;
  return settings;
}

/**
 * Full content settings view (JSON settings + User-column preferences).
 * Use this for the tRPC `user.getSettings` endpoint / SSR hydration so the
 * client can patch all toggles in a single React Query cache.
 */
export async function getUserContentSettings(id: number): Promise<UserContentSettings> {
  const result = await userSettingsCache().fetch([id]);
  const raw = result[id];
  if (!raw) return {};
  const { userId, ...rest } = raw;
  return rest;
}

/**
 * The one place `User.settings` is written.
 *
 * `settings` is a single JSON column with many independent writers (content
 * prefs, feature toggles, tour progress, notice dismissals, creator shop,
 * gallery defaults). Every one of them used to read the blob into JS, compute a
 * new object, and write that object back. Two such writers overlapping lose one
 * of the two edits: the second writer's snapshot was taken before the first
 * writer's commit, so writing it back restores the pre-edit value of every key
 * it happens to carry — including keys it was never asked to change.
 *
 * The cure is structural rather than temporal: never send a value that was read
 * in JS. Each op below compiles to an expression over the *current* column, so
 * the read and the write are one statement and there is no JS-side window at
 * all. Under READ COMMITTED, Postgres re-evaluates a SET expression against the
 * updated row when a concurrent transaction has just written it, so two
 * overlapping patches compose instead of clobbering.
 *
 * Ops (all optional, all applied in one statement, in this order):
 *  - `set`           — replace these top-level keys outright. The patch WINS over
 *                      the stored value; that is the whole point, so the operand
 *                      order of the `||` below is load-bearing rather than stylistic.
 *  - `mergeInto`     — merge one level INTO these top-level object keys, so a
 *                      sibling sub-key another writer added survives.
 *  - `deepMergeInto` — merge one level further: a sub-key of a top-level object is
 *                      itself merged rather than replaced. `mergeInto` alone still
 *                      loses a race between two writers of the SAME sub-key (e.g.
 *                      two `tourSettings.welcome` writes), because it replaces
 *                      `tourSettings.welcome` wholesale; this composes the two
 *                      writers' fields instead. Only `tourSettings` uses this today.
 *  - `removeFrom`    — delete these SUB-keys from a top-level object key (e.g. one
 *                      slug from `hiddenApps`), leaving its other sub-keys alone.
 *  - `remove`        — delete these top-level keys.
 *
 * 🔴 `set` and `mergeInto` do NOT compose on the SAME top-level key, and neither
 * does `deepMergeInto` or `removeFrom` with any of them. All of them read `settings->key` — the
 * STORED column — not the partially-built expression, so combining ops on one key
 * makes the later op win over the earlier op's in-progress result rather than
 * compose with it. No caller does this today; if one ever needs to, make the ops
 * read from the accumulated expression instead of the column.
 *
 * Values are bound as parameters, never spliced into the statement text —
 * `JSON.stringify` escapes `"` and `\` but not `'`, so a setting value holding
 * an apostrophe would otherwise close the literal early.
 *
 * Pass `tx` to run inside a caller's transaction; the caller then owns the
 * cache bust, which must happen after commit (Redis I/O inside a transaction
 * burns the transaction's wall-clock budget).
 */
export type UserSettingsPatch = {
  set?: Record<string, unknown>;
  mergeInto?: Record<string, Record<string, unknown>>;
  /** One level deeper than `mergeInto`: top-level key -> sub-key -> patch. */
  deepMergeInto?: Record<string, Record<string, Record<string, unknown>>>;
  /** Top-level object key -> the sub-keys to delete from it. */
  removeFrom?: Record<string, string[]>;
  remove?: string[];
  /** `userUpdateCounter` label, so consolidating the writers does not collapse the
   *  per-call-site attribution the metric already carried. */
  location?: string;
};

type RawClient = Pick<typeof dbWrite, '$queryRawUnsafe'>;

/**
 * The stored `settings` column as a jsonb OBJECT: the stored value when it is one, `{}`
 * otherwise. Every writer of `User.settings` starts from this, never from the bare column.
 *
 * 🔴 `COALESCE(settings, '{}')` is NOT this. It replaces only SQL NULL, so a stored JSON
 * `null` or an array passes straight through, and the two operations the writers build on
 * both go wrong on it: `jsonb || jsonb` CONCATENATES instead of merging
 * (`'null' || '{"a":1}'` is `[null, {"a": 1}]`, and every later write appends another
 * element — unbounded growth, with every key permanently unreadable), and `jsonb_set`
 * RAISES (`path element at position 1 is not an integer` on an array, `cannot set path in
 * scalar` on a scalar), so the write fails outright for that user. Treating a non-object as
 * `{}` makes the next write repair the row — the same self-healing property the nested-key
 * guards in `patchUserSettings` restore one level down.
 *
 * The top level and every nested key share one builder, `asJsonbObject`, so a change to
 * the guard cannot reach one level and miss the other.
 */
const SETTINGS_AS_OBJECT = asJsonbObject('settings');

export async function patchUserSettings(
  userId: number,
  patch: UserSettingsPatch,
  tx?: RawClient
): Promise<UserSettingsSchema> {
  const set = patch.set && Object.keys(patch.set).length ? patch.set : undefined;
  const mergeInto = Object.entries(patch.mergeInto ?? {}).filter(
    ([, value]) => value && Object.keys(value).length
  );
  const deepMergeInto = Object.entries(patch.deepMergeInto ?? {})
    .map(
      ([key, subPatch]) =>
        [
          key,
          Object.entries(subPatch ?? {}).filter(([, value]) => value && Object.keys(value).length),
        ] as const
    )
    .filter(([, subEntries]) => subEntries.length);
  const removeFrom = Object.entries(patch.removeFrom ?? {}).filter(
    ([, subKeys]) => subKeys && subKeys.length
  );
  const remove = patch.remove?.length ? patch.remove : undefined;

  const client = tx ?? dbWrite;

  // Nothing to write, but the contract is still "the settings this user now has".
  // Read the ROW, never the cache: `getUserSettings` is Redis-backed, and both `tx`
  // callers reach this branch with an empty patch — `updateCreatorShopSettings` when
  // every field of its all-optional input is omitted, and the gallery copy when the
  // model already carries default gallery settings. A Redis round trip there would
  // burn the caller's interactive-transaction budget (Prisma's default is 5s), and
  // the repo's `no-io-in-transaction` lint rule is a call-name denylist that cannot
  // see it. Reading the row also keeps the return value consistent with the write
  // path below, which returns `RETURNING settings` rather than a cached blob.
  if (!set && !mergeInto.length && !deepMergeInto.length && !removeFrom.length && !remove) {
    const current = await client.$queryRawUnsafe<{ settings: UserSettingsSchema | null }[]>(
      `SELECT settings FROM "User" WHERE id = $1`,
      userId
    );
    if (!current.length) throw throwNotFoundError(`No user with id ${userId}`);
    // Same shape rule as the write path, which can only ever RETURN an object.
    const stored: unknown = current[0]?.settings;
    return isPlainSettingsObject(stored) ? stored : {};
  }

  const values: unknown[] = [];
  // Returns the `$N` placeholder for a newly bound value.
  const bind = (value: unknown) => `$${values.push(value)}`;

  // The base is the guarded column, not `COALESCE(settings, …)`: the top level carries the
  // same concatenate-instead-of-merge hazard as the nested keys below (see SETTINGS_AS_OBJECT).
  let expr = SETTINGS_AS_OBJECT;
  if (set) expr = `(${expr} || ${bind(JSON.stringify(set))}::jsonb)`;
  for (const [key, value] of mergeInto) {
    // `settings->$key` reads the CURRENT column inside the same statement — that is
    // what makes the nested merge atomic rather than a read-modify-write.
    //
    // 🔴 The `jsonb_typeof` test is the same guard, and for the same reason, as the one
    // in `setAlertDismissed` below. Nothing enforces a shape on a JSON column, and
    // `jsonb || jsonb` does NOT raise on a non-object — it CONCATENATES, so a stored
    // `{"chat": 7}` merges to `{"chat": [7, {...}]}` and every later write appends
    // another element. That is unbounded growth in the column plus permanently
    // undefined reads for that key, from a value no statement here would reject.
    //
    // The direction matters: a plain `COALESCE` would make this primitive SELF-WORSENING
    // where the whole-key `set` it replaced was self-healing (a rewrite overwrote the bad
    // value). Treating a non-object as absent restores that property — the next write
    // repairs the row. This is hardening, not a live fix: sampled prod rows are 100%
    // objects for every key written this way, but `mergeInto` is now the designated
    // nested-write primitive for `chat`, `features`, `creatorShop` and `gallerySettings`
    // (`tourSettings` uses `deepMergeInto`, below), so the gap would be inherited
    // four times over.
    const k = bind(key);
    expr =
      `(${expr} || jsonb_build_object(${k}::text, ` +
      `${asJsonbObject(`settings->${k}::text`)} ` +
      `|| ${bind(JSON.stringify(value))}::jsonb))`;
  }
  for (const [key, subEntries] of deepMergeInto) {
    // Same guard as `mergeInto`, applied twice: once for the top-level key (so a
    // malformed `tourSettings` doesn't concatenate) and once per sub-key (so a
    // malformed `tourSettings.welcome` doesn't either). Both reads are of the STORED
    // column, same reasoning as the `set`/`mergeInto` non-composition note above.
    const k = bind(key);
    let sub = asJsonbObject(`settings->${k}::text`);
    for (const [subKey, value] of subEntries) {
      const sk = bind(subKey);
      sub =
        `(${sub} || jsonb_build_object(${sk}::text, ` +
        `${asJsonbObject(`settings->${k}::text->${sk}::text`)} ` +
        `|| ${bind(JSON.stringify(value))}::jsonb))`;
    }
    expr = `(${expr} || jsonb_build_object(${k}::text, ${sub}))`;
  }
  for (const [key, subKeys] of removeFrom) {
    // Same stored-column read and the same non-object guard as `mergeInto`: a malformed
    // value under `key` becomes `{}` (self-healing) rather than raising on `jsonb - text[]`
    // over a scalar. `jsonb - text[]` drops every listed sub-key in one go.
    const k = bind(key);
    expr =
      `(${expr} || jsonb_build_object(${k}::text, ` +
      `${asJsonbObject(`settings->${k}::text`)} - ${bind(subKeys)}::text[]))`;
  }
  // `jsonb - text[]` drops every listed key in one go, so the names bind as one array.
  if (remove) expr = `(${expr} - ${bind(remove)}::text[])`;

  const rows = await client.$queryRawUnsafe<{ settings: UserSettingsSchema | null }[]>(
    `UPDATE "User" SET settings = ${expr} WHERE id = ${bind(userId)} RETURNING settings`,
    ...values
  );
  // A raw UPDATE matching no row is a silent no-op, where the `user.update` this
  // replaced raised Prisma P2025. A moderator acting on a deleted user must not get
  // a success back.
  if (!rows.length) throw throwNotFoundError(`No user with id ${userId}`);
  userUpdateCounter?.inc({ location: patch.location ?? 'user.service:patchUserSettings' });

  if (!tx) await bustUserSettings(userId);
  return rows[0]?.settings ?? {};
}

/** Drop every per-user cache that mirrors the settings blob. */
export async function bustUserSettings(userId: number) {
  await userSettingsCache().bust([userId]);
  // Keep the read-time metric-privacy defaults cache consistent with a settings write
  // (the `hideModel*` flags live in `settings`); TTL backstops any other writer.
  await bustUserMetricPrivacyDefaultsCache(userId);
}

/**
 * Split a caller-supplied settings object into the keys to write and the keys to
 * delete. An explicit `undefined` marks a key for removal — the tRPC transformer
 * carries that over the wire and zod keeps the key, so `user.setSettings` really
 * can ask for one. Single source of this rule: every settings write goes through
 * it, so the two halves cannot drift apart at one call site.
 */
export function splitSettingsPatch(settings: UserSettingsInput): UserSettingsPatch {
  return {
    set: removeEmpty(settings),
    remove: Object.entries(settings)
      .filter(([, value]) => value === undefined)
      .map(([key]) => key),
  };
}

/**
 * Shallow set/remove of top-level settings keys. A key whose value is
 * `undefined` is deleted; everything else is written as given.
 */
export async function setUserSetting(userId: number, settings: UserSettingsInput) {
  return patchUserSettings(userId, {
    ...splitSettingsPatch(settings),
    // Was two statements with two labels (`:set` and `:remove`); it is one statement now,
    // so it reports one.
    location: 'user.service:setUserSetting:set',
  });
}

/**
 * Add or drop one id in `settings.dismissedAlerts`, as a set operation on the
 * stored array rather than a whole-array rewrite. Two dismissals of *different*
 * notices can now overlap without either being lost — which the previous
 * read-the-array-in-JS-and-write-it-back form could not survive.
 */
/**
 * Set `meta.emailVerificationRequired` without reading `meta` into JS first.
 *
 * `User.meta` is shared: `banDetails`, `muteReason`/`mutedBy`, contest-ban state and more live on it,
 * written by moderation paths that know nothing about this one. A read-modify-write would clobber
 * whichever of them landed in the window — and the read would be off the replica, so the window is
 * replica lag rather than milliseconds. `jsonb_set` merges in the database, touching one key.
 */
export async function setEmailVerificationRequired(userId: number, required: boolean) {
  await dbWrite.$executeRaw`
    UPDATE "User"
    SET meta = jsonb_set(COALESCE(meta, '{}'::jsonb), '{emailVerificationRequired}', to_jsonb(${required}::boolean))
    WHERE id = ${userId}
  `;
  userUpdateCounter?.inc({ location: 'user.service:setEmailVerificationRequired' });
}

export async function setAlertDismissed(userId: number, alertId: string, dismissed: boolean) {
  // `settings->'dismissedAlerts'` is read inside the statement, so nothing about the
  // array is carried through JS. Add is idempotent (`@>` containment guard); `jsonb_agg`
  // over an empty set yields NULL, hence the COALESCE to an empty array.
  //
  // `WITH ORDINALITY` + `ORDER BY ord` makes the surviving elements' order explicit rather
  // than incidental. Nothing DEPENDS on that order — `dismissedAlerts` is read as a set
  // (membership tests only) — and no test pins it, so treat this as intent, not a
  // guarantee: dropping the `ORDER BY` is very likely an equivalent mutant.
  //
  // The `jsonb_typeof` test is not paranoia about our own writers — nothing enforces a
  // shape on a JSON column, and `jsonb_array_elements` raises on a non-array, which
  // would turn one malformed row into a permanent 500 on every dismissal for that user.
  // Treating a non-array as empty self-heals it on the next write, which is what the
  // whole-array rewrite used to do implicitly. The same holds one level up: `jsonb_set`
  // raises on a non-object `settings`, hence SETTINGS_AS_OBJECT rather than a COALESCE.
  const current = `CASE WHEN jsonb_typeof(settings->'dismissedAlerts') = 'array'
                        THEN settings->'dismissedAlerts' ELSE '[]'::jsonb END`;
  const next = dismissed
    ? `CASE WHEN ${current} @> to_jsonb($1::text) THEN ${current}
            ELSE ${current} || jsonb_build_array($1::text) END`
    : `COALESCE((
         SELECT jsonb_agg(e ORDER BY ord)
         FROM jsonb_array_elements(${current}) WITH ORDINALITY AS t(e, ord)
         WHERE e <> to_jsonb($1::text)
       ), '[]'::jsonb)`;

  const rows = await dbWrite.$queryRawUnsafe<{ settings: UserSettingsSchema | null }[]>(
    `UPDATE "User"
     SET settings = jsonb_set(${SETTINGS_AS_OBJECT}, '{dismissedAlerts}', ${next})
     WHERE id = $2
     RETURNING settings`,
    alertId,
    userId
  );
  userUpdateCounter?.inc({ location: 'user.service:setAlertDismissed' });
  await bustUserSettings(userId);
  return rows[0]?.settings?.dismissedAlerts ?? [];
}
// #endregion
