import { collectionItemAddedByIdForViewer } from '~/server/utils/collection-item-adder';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import {
  ACTION_UNAVAILABLE_WHILE_IMPERSONATING,
  assertNotImpersonating,
} from '~/server/auth/refuse-while-impersonating';
import { ownerViewerId } from '~/server/auth/full-user-credential';
import {
  assertMayLoosenImages,
  assertMayLoosenImagesAs,
  withheldImageIds,
  withheldWriteRefusedError,
} from '~/server/services/moderator-withheld.service';
import { Prisma } from '@prisma/client';
import { hasScanWorkflowSql } from '~/server/common/judge-rating';
import { queueNeverScannedRescan } from '~/server/services/judge-collection-rescan.service';
import {
  resolveReviewQueueExclusions,
  reviewQueueVisibleTargetSql,
} from '~/server/services/collection-review.sql';
import { canReadCollectionItems } from '~/server/services/collection-item-access';
import type { FolderWriteAccess } from '~/server/services/profile-folder-guard';
import { assertFolderWriteAllowed } from '~/server/services/profile-folder-guard';
import { canRemoveAnyCollectionItem } from '~/shared/utils/collection-item-removal';
import type { CreateFolderInput } from '~/server/schema/profile-folders.schema';
import { profileFolderLimits } from '~/server/schema/profile-folders.schema';
import { withDistributedLock } from '~/server/utils/distributed-lock';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { newTagNames } from '~/server/services/new-tag-names';
import { getAutoFeatureUserId, isAutoFeaturedRow } from '~/server/common/auto-feature';
import { omit, uniq, uniqBy } from 'lodash-es';
import type { SessionUser } from '~/types/session';
import type { CoverageAudience } from '~/server/services/generation/coverage-source';
import { FEATURED_MODEL_COLLECTION_ID } from '~/server/common/constants';
import {
  ArticleSort,
  CollectionItemSort,
  CollectionReviewSort,
  CollectionSort,
  ImageSort,
  ModelSort,
  NotificationCategory,
  NsfwLevel,
  PostSort,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { hasBlockMarker } from '~/server/common/image-visibility';
import { dbRead, dbWrite } from '~/server/db/client';
import { int4Only, runHotRead13 } from '~/server/services/hot-reads-13.reads';
import { hotReads14OnForId } from '~/server/services/hot-reads-14.reads';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { deleteUnpaidContestEntries } from '@civitai/db-queries/challenge-entry-fee';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { notWithheldImageSql } from '@civitai/shared/retracted-media-tier';
import { getImageTagRows } from '~/server/redis/image-tag-rows';
import {
  bustContestCollectionItemsCache,
  bustContestCollectionItemsCacheForItems,
} from '~/server/services/contest-collection-items.cache';
import {
  PARTICIPATION_BANNED_MESSAGE,
  isParticipationBanned,
} from '~/server/services/participation-ban';
import { getEntityOwnerId } from '~/server/services/entity-owner.service';
import { withCollectionSubmissionLimits } from '~/server/services/collection-submission-limit';
import { logToAxiom } from '~/server/logging/client';
import { queueCollectionMembershipUpdate } from '~/server/services/collection-index-sync';
import { UserHubSourceType } from '~/shared/utils/prisma/enums';
import { SONGS_UNAVAILABLE_MESSAGE } from '~/shared/form-graph/generation/audio/song-metadata';
import { isRestrictedImage, RESTRICTED_IMAGE_REASON } from '~/shared/utils/restricted-image';
import {
  collectionItemLagId,
  getDbWithoutLag,
  kyselyMatching,
  preventReplicationLag,
} from '~/server/db/db-lag-helpers';
import { dbReadFallbackCounter } from '~/server/prom/client';
import { recordChallengeEntrySubmitted } from '~/server/prom/challenge.metrics';
import {
  refreshHasReceivedReviews,
  tagIdsForImagesCache,
  userCollectionCountCache,
  userFolderCountCache,
} from '~/server/redis/caches';
import { syncReviewsOfMovedPosts } from '~/server/services/resourceReview.visibility';
import { REDIS_SYS_KEYS, sysRedis, withSysReadDeadline } from '~/server/redis/client';
import { logSysRedisFailOpen } from '~/server/redis/fail-open-log';
import type { GetByIdInput, UserPreferencesInput } from '~/server/schema/base.schema';
import { userPreferencesSchema } from '~/server/schema/base.schema';
import type {
  AddCollectionItemInput,
  BulkSaveCollectionItemsInput,
  CollectionMetadataSchema,
  GetAllCollectionItemsSchema,
  GetAllCollectionsInfiniteSchema,
  GetAllUserCollectionsInputSchema,
  GetUserCollectionItemsByItemSchema,
  RemoveCollectionItemInput,
  SetCollectionItemNsfwLevelInput,
  SetItemScoreInput,
  UpdateCollectionCoverImageInput,
  UpdateCollectionItemsStatusInput,
  UpsertCollectionInput,
  SetCollectionAiReviewInput,
  SetCollectionArchivedInput,
} from '~/server/schema/collection.schema';
import { collectionAiReviewSchema } from '~/server/schema/collection.schema';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import { isNotTag, isTag } from '~/server/schema/tag.schema';
import { collectionsSearchIndex } from '~/server/search-index';
import { collectionWithoutImageSelect } from '~/server/selectors/collection.selector';
import { imageSelect } from '~/server/selectors/image.selector';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  readCollectionByIdViaKysely,
  readCollectionByIdViaPrisma,
} from '~/server/services/hot-reads-10.reads';
import type { ArticleGetAll } from '~/server/services/article.service';
import { homeBlockCacheBust } from '~/server/services/home-block-cache.service';
import { getModeratedTags } from '~/server/services/system-cache';
import { applyTagRules, insertTagsOnImageNew } from '~/server/services/tagsOnImageNew.service';
import type { ImagesInfiniteModel } from '~/server/services/image.service';
import { getAllImages, enqueueImageIngestion } from '~/server/services/image.service';
import type { GetModelsWithImagesAndModelVersions } from '~/server/services/model.service';
import { createNotification } from '~/server/services/notification.service';
import { bustOrchestratorModelCache } from '~/server/services/orchestrator/models';
import { sanitizeProvenance } from '~/server/services/orchestrator/remix-provenance';
import { pickClientStillImageColumns } from '~/server/utils/image-columns';
import {
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
  imageUrlUnavailableError,
  keysIn,
} from '~/server/services/image-url-ownership';
import { startUploadBytesCheck } from '~/server/services/upload-bytes-check';
import type { PostsInfiniteModel } from '~/server/services/post.service';
import { getPostsInfinite, scanSongTitlesOfPosts } from '~/server/services/post.service';
import { enqueueJobs } from '~/server/services/job-queue.service';
import {
  collectionBecameVisible,
  shouldScanCollection,
} from '~/server/services/text-scan/actions/collection';
import { scanEntityInBackground } from '~/server/services/text-scan/submit';
import { amIBlockedByUser } from '~/server/services/user.service';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwConflictError,
  throwInsufficientFundsError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { ownerMediaAllowed } from '~/server/common/image-block-marker';
import {
  allBrowsingLevelsFlag,
  nsfwBrowsingLevelsFlag,
  parseBitwiseBrowsingLevel,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  DETAIL_BACKED_REASONS,
  resolveRejectionCopy,
} from '~/shared/constants/collection-rejection.constants';
import type { CollectionItemRejectionReason } from '~/shared/utils/prisma/enums';
import { MediaType } from '~/shared/utils/prisma/enums';
import {
  ArticleStatus,
  ChallengeSource,
  ChallengeStatus,
  CollectionContributorPermission,
  Availability,
  CollectionInviteStatus,
  CollectionItemStatus,
  CollectionMode,
  CollectionReadConfiguration,
  CollectionType,
  CollectionWriteConfiguration,
  EntityType,
  HomeBlockType,
  ImageIngestionStatus,
  JobQueueType,
  MetricTimeframe,
  ModelModifier,
  ModelStatus,
  TagTarget,
} from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { assertUserChallengeAcceptingEntries } from '~/server/games/daily-challenge/challenge-entry-gate';
import {
  getIncompatibleEntryImageIds,
  INCOMPATIBLE_BASE_MODEL_MESSAGE,
} from '~/server/games/daily-challenge/challenge-resource-compat';
import { detachPostsFromCollection } from '~/server/services/collection-post-detach';
import { liveInviteWhere } from '~/server/services/collection-invite.utils';
import {
  collectionItemCoversSql,
  getServableCoverCollectionIds,
  isCoverWithinBrowsingLevel,
} from '~/server/services/collection-cover-visibility';
import {
  assertImageVisibleToViewer,
  canSeeSongs,
  songsHiddenSql,
} from '~/server/services/image-visibility.service';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import {
  JUDGE_RATING_METADATA_KEY,
  stripBlockProvenanceMetadata,
} from '~/shared/utils/block-provenance-metadata';
import {
  assertCollectionItemsVisibleToViewer,
  type CollectionItemKey,
} from '~/server/services/collection-item-visibility';
import {
  collectionSupportsCollaborators,
  freeGrantBaseline,
  isCollaboratorRow,
} from '~/server/services/collection-permission.utils';

// Lazy, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
const modelService = () => import('~/server/services/model.service');

// Lazy, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
const articleService = () => import('~/server/services/article.service');

export type CollectionContributorPermissionFlags = {
  collectionId: number;
  read: boolean;
  write: boolean;
  writeReview: boolean;
  manage: boolean;
  follow: boolean;
  isContributor: boolean;
  isCollaborator: boolean;
  collaborationDisabled: boolean;
  // Archived collections stay readable but accept no new entries — write/writeReview are
  // forced false for everyone, the owner and moderators included.
  archived: boolean;
  isOwner: boolean;
  followPermissions: CollectionContributorPermission[];
  publicCollection: boolean;
  collectionType: CollectionType | null;
  collectionMode: CollectionMode | null;
};

// Collection random ordering utilities
// Generates an hourly seed for consistent random ordering across requests
function computeHourlySeed(): number {
  return Math.floor(Date.now() / (1000 * 60 * 60));
}

// Get the current random seed from Redis, or compute a new one
export async function getCollectionRandomSeed(): Promise<number> {
  // Fail open + wall-clock deadline: a Random-sorted collection view should
  // degrade to a locally-computed hourly seed, not 500/park, on a sysRedis blip.
  // computeHourlySeed() is the same value this function writes on a cache miss,
  // so a degraded read just skips the shared-cache round-trip.
  let cached: string | null;
  try {
    cached = await withSysReadDeadline(sysRedis.get(REDIS_SYS_KEYS.COLLECTION.RANDOM_SEED));
  } catch (err) {
    logSysRedisFailOpen('read-degraded', 'getCollectionRandomSeed', err);
    return computeHourlySeed();
  }
  if (cached) return Number(cached);

  const seed = computeHourlySeed();
  // Store with 2 hour TTL to ensure it persists across the hour
  await sysRedis.set(REDIS_SYS_KEYS.COLLECTION.RANDOM_SEED, seed.toString(), { EX: 60 * 60 * 2 });
  return seed;
}

// Update the seed in Redis (called by the hourly job)
export async function updateCollectionRandomSeed(): Promise<number> {
  const seed = computeHourlySeed();
  await sysRedis.set(REDIS_SYS_KEYS.COLLECTION.RANDOM_SEED, seed.toString(), { EX: 60 * 60 * 2 });
  return seed;
}

export const getAllCollections = async <TSelect extends Prisma.CollectionSelect>({
  input: { limit, cursor, privacy, types, userId, sort, ids, modes, query },
  user,
  select,
}: {
  input: GetAllCollectionsInfiniteSchema;
  select: TSelect;
  user?: SessionUser;
}) => {
  if (privacy && !user?.isModerator) privacy = [CollectionReadConfiguration.Public];

  // `id` is the unique tiebreaker: `createdAt` alone leaves rows that share a timestamp in no
  // defined order, so a page boundary between two of them could repeat or skip one.
  const orderBy: Prisma.CollectionFindManyArgs['orderBy'] = [{ createdAt: 'desc' }, { id: 'desc' }];
  if (sort === CollectionSort.MostContributors)
    orderBy.unshift({ contributors: { _count: 'desc' } });

  // 🔴 The newest-first cursor is a hand-written keyset, NOT Prisma's `cursor` argument.
  // `Collection.createdAt` is nullable, and Prisma (6.x engine, `QueryArguments::
  // requires_inmemory_processing`) treats any `cursor` combined with an orderBy on a nullable
  // field — or with an orderBy that is not unique — as needing in-memory pagination: it drops
  // LIMIT/OFFSET from the SQL, reads every row from the cursor to the end of the table, and
  // applies `take` in the engine, so a page-2 call reads the whole tail of the table. The keyset
  // below keeps the same inclusive semantics in SQL (the cursor row first, then everything after
  // it in `createdAt DESC NULLS FIRST, id DESC` order), so LIMIT stays in the query.
  //
  // MostContributors still uses Prisma's cursor, so it is still paginated in memory: a relation
  // `_count` cannot be keyset in a Prisma `where`.
  let keyset: Prisma.CollectionWhereInput | undefined;
  let useKeyset = false;
  if (cursor && sort !== CollectionSort.MostContributors) {
    useKeyset = true;
    // The anchor is read without the listing's filters, as Prisma's cursor subquery was.
    const anchor = await dbRead.collection.findUnique({
      where: { id: cursor },
      select: { createdAt: true },
    });
    // Postgres sorts NULLs FIRST under DESC, so a null-createdAt anchor is followed by the
    // remaining null rows (lower ids) and then every dated row; a dated anchor by its own
    // timestamp's lower ids and then every strictly older row (a NULL is never `lt`).
    // A cursor id that matches no row returns an empty page, as Prisma's cursor did.
    keyset = !anchor
      ? { id: { in: [] } }
      : anchor.createdAt === null
        ? { OR: [{ createdAt: null, id: { lte: cursor } }, { createdAt: { not: null } }] }
        : {
            OR: [
              { createdAt: anchor.createdAt, id: { lte: cursor } },
              { createdAt: { lt: anchor.createdAt } },
            ],
          };
  }

  // Optional case-insensitive name search (additive — `query` is omitted by every
  // pre-existing caller, so `undefined` leaves the where clause byte-identical).
  const trimmedQuery = query?.trim();

  // Playlists hold songs: until music is public, only the owner's own list and viewers who can see
  // songs include them. A NULL type is an untyped collection, so it is matched explicitly.
  const showsPlaylists = canSeeSongs(user) || (!!user && userId === user.id);

  const and: Prisma.CollectionWhereInput[] = [];
  if (!showsPlaylists) and.push({ OR: [{ type: null }, { type: { not: CollectionType.Music } }] });
  if (keyset) and.push(keyset);

  const collections = await dbRead.collection.findMany({
    take: limit,
    cursor: cursor && !useKeyset ? { id: cursor } : undefined,
    where: {
      AND: and.length > 0 ? and : undefined,
      id: ids && ids.length > 0 ? { in: ids } : undefined,
      read: privacy && privacy.length > 0 ? { in: privacy } : CollectionReadConfiguration.Public,
      type: types && types.length > 0 ? { in: types } : undefined,
      userId,
      mode: modes && modes.length > 0 && user?.isModerator ? { in: modes } : undefined,
      name: trimmedQuery ? { contains: trimmedQuery, mode: 'insensitive' } : undefined,
      // Profile folders are listed on the profile only. `{ not }` alone would also drop NULL modes.
      OR: [{ mode: null }, { mode: { not: CollectionMode.Folder } }],
    },
    select,
    orderBy,
  });

  return collections;
};

/**
 * `getUserCollectionPermissionsByIds`' read. `kysely`: the statement runs on the pg pools, which
 * parse a user-defined enum array only once `registerEnumArrayTypeParsers` has run, so it reads
 * `contributorPermissions` as `text[]` (the same strings Prisma returns) rather than depend on that.
 */
export function collectionPermissionsStatement({
  ids,
  userId,
  kysely = false,
}: {
  ids: number[];
  userId?: number;
  kysely?: boolean;
}) {
  return Prisma.sql`
    SELECT
      c.id,
      c.read::"CollectionReadConfiguration" as "read",
      c.write::"CollectionWriteConfiguration" as "write",
      c."userId",
      c.type::"CollectionType" as "type",
      c.mode::"CollectionMode" as "mode",
      c."collaborationDisabledAt",
      c."archivedAt",
      ${
        userId
          ? Prisma.sql`cc.permissions${
              kysely ? Prisma.raw('::text[]') : Prisma.empty
            } as "contributorPermissions", ci.id IS NOT NULL as "hasAcceptedSeat"`
          : Prisma.sql`NULL as "contributorPermissions", false as "hasAcceptedSeat"`
      }
    FROM "Collection" c
    ${
      userId
        ? Prisma.sql`
          LEFT JOIN "CollectionContributor" cc ON cc."collectionId" = c.id AND cc."userId" = ${userId}
          LEFT JOIN "CollectionInvite" ci ON ci."collectionId" = c.id AND ci."userId" = ${userId}
            AND ci.status = ${CollectionInviteStatus.Accepted}::"CollectionInviteStatus"
        `
        : Prisma.empty
    }
    WHERE c.id IN (${Prisma.join(ids)})
  `;
}

export async function getUserCollectionPermissionsByIds({
  ids,
  userId,
  isModerator,
}: {
  ids: number[];
  userId?: number;
  isModerator?: boolean;
}): Promise<CollectionContributorPermissionFlags[]> {
  if (ids.length === 0) return [];

  type CollectionPermissionRow = {
    id: number;
    read: CollectionReadConfiguration;
    write: CollectionWriteConfiguration;
    userId: number;
    type: CollectionType | null;
    mode: CollectionMode | null;
    contributorPermissions: CollectionContributorPermission[] | null;
    collaborationDisabledAt: Date | null;
    archivedAt: Date | null;
    hasAcceptedSeat: boolean;
  };

  // On the Kysely path, collection ids past int4 are left out (Prisma matched no row for them), and
  // a viewer id past int4 keeps the read on Prisma, which matches no contributor or invite row for
  // it where the pg pools would raise "out of range".
  const kyselyOn = hotReads14OnForId(userId);
  const askedIds = kyselyOn ? int4Only(ids) : ids;
  const collections = askedIds.length
    ? await runHotRead13<CollectionPermissionRow>(
        dbRead,
        collectionPermissionsStatement({ ids: askedIds, userId, kysely: kyselyOn }),
        kyselyOn,
        'tag'
      )
    : [];

  const collectionMap = new Map(collections.map((c) => [c.id, c]));

  const results = ids.map((id) => {
    const collection = collectionMap.get(id);

    if (!collection) {
      return createEmptyPermissions(id);
    }

    const permissions: CollectionContributorPermissionFlags = {
      collectionId: collection.id,
      read: false,
      write: false,
      writeReview: false,
      manage: false,
      follow: false,
      isContributor: false,
      isCollaborator: false,
      collaborationDisabled: !!collection.collaborationDisabledAt,
      archived: !!collection.archivedAt,
      isOwner: false,
      publicCollection: false,
      followPermissions: [],
      collectionType: collection.type,
      collectionMode: collection.mode,
    };

    if (
      collection.read === CollectionReadConfiguration.Public ||
      collection.read === CollectionReadConfiguration.Unlisted
    ) {
      permissions.read = true;
      permissions.follow = true;
      permissions.followPermissions.push(CollectionContributorPermission.VIEW);
      permissions.publicCollection = true;
    }

    if (collection.write === CollectionWriteConfiguration.Public) {
      permissions.follow = true;
      permissions.write = true;
      permissions.followPermissions.push(CollectionContributorPermission.ADD);
    }

    if (collection.write === CollectionWriteConfiguration.Review) {
      permissions.follow = true;
      permissions.writeReview = true;
      permissions.followPermissions.push(CollectionContributorPermission.ADD_REVIEW);
    }

    const freelyGranted = freeGrantBaseline(collection);

    if (collection.collaborationDisabledAt) {
      permissions.write = false;
      permissions.writeReview = false;
      permissions.followPermissions = permissions.followPermissions.filter(
        (p) =>
          p !== CollectionContributorPermission.ADD &&
          p !== CollectionContributorPermission.ADD_REVIEW
      );
    }

    if (!userId) {
      return permissions;
    }

    if (userId === collection.userId) {
      permissions.isOwner = true;
      permissions.manage = true;
      permissions.read = true;
      permissions.write = true;
    }

    if (isModerator && !permissions.isOwner) {
      permissions.manage = true;
      permissions.read = true;
      permissions.write = collection.write === CollectionWriteConfiguration.Public;
      permissions.writeReview = collection.write === CollectionWriteConfiguration.Review;
    }

    const contributorPermissions = collection.contributorPermissions;

    if (!contributorPermissions || permissions.isOwner) {
      return permissions;
    }

    permissions.isContributor = true;

    permissions.isCollaborator =
      collectionSupportsCollaborators(collection) &&
      isCollaboratorRow({
        permissions: contributorPermissions,
        freeBaseline: freelyGranted,
        hasAcceptedSeat: collection.hasAcceptedSeat,
      });

    if (contributorPermissions.includes(CollectionContributorPermission.VIEW)) {
      permissions.read = true;
    }

    // A contributor row that merely mirrors the free-tier grant (e.g. a follower auto-added
    // with the collection's own followPermissions) must not resurrect access the lapse block
    // just closed — only a grant beyond the free tier survives a lapse.
    if (
      contributorPermissions.includes(CollectionContributorPermission.ADD) &&
      (!collection.collaborationDisabledAt ||
        !freelyGranted.has(CollectionContributorPermission.ADD))
    ) {
      permissions.write = true;
    }

    if (
      contributorPermissions.includes(CollectionContributorPermission.ADD_REVIEW) &&
      (!collection.collaborationDisabledAt ||
        !freelyGranted.has(CollectionContributorPermission.ADD_REVIEW))
    ) {
      permissions.writeReview = true;
    }

    if (contributorPermissions.includes(CollectionContributorPermission.MANAGE)) {
      permissions.manage = true;
    }

    return permissions;
  });

  // Archive is an absolute write block, applied after every per-user grant above so it also
  // closes the owner and moderator branches — an archived collection accepts no new entries
  // from anyone until it's unarchived. Read/manage are untouched, so the owner can still view
  // it and unarchive it.
  for (const permission of results) {
    if (permission.archived) {
      permission.write = false;
      permission.writeReview = false;
    }
  }

  return results;
}

export async function getUserCollectionPermissionsById({
  id,
  userId,
  isModerator,
}: {
  id: number;
  userId?: number;
  isModerator?: boolean;
}): Promise<CollectionContributorPermissionFlags> {
  const results = await getUserCollectionPermissionsByIds({ ids: [id], userId, isModerator });
  return results[0] ?? createEmptyPermissions(id);
}

// The exact permissions array a follow row is written with for a given read/write pair.
// Order matters — the contributor resync compares it against stored rows with `equals` — so it
// must stay identical to the order `getUserCollectionPermissionsByIds` builds
// `followPermissions` in above.
function freeGrantPermissions(collection: {
  read: CollectionReadConfiguration;
  write: CollectionWriteConfiguration;
}): CollectionContributorPermission[] {
  const permissions: CollectionContributorPermission[] = [];
  if (collection.read !== CollectionReadConfiguration.Private) {
    permissions.push(CollectionContributorPermission.VIEW);
  }
  if (collection.write === CollectionWriteConfiguration.Public) {
    permissions.push(CollectionContributorPermission.ADD);
  }
  if (collection.write === CollectionWriteConfiguration.Review) {
    permissions.push(CollectionContributorPermission.ADD_REVIEW);
  }
  return permissions;
}

// Where a new entry lands. The queue is for the public: everyone the collection has actually
// vouched for — the owner, its managers, and the collaborators it invited — posts straight through.
//
// `writeReview` alone can't express that. It is granted to EVERYONE on a write:Review collection,
// the owner included, so reading it by itself put the people who work the queue into their own
// queue: production carries 108 items a collection's own owner submitted and never approved, the
// oldest from 2025-01-03. `isCollaborator` is the invited half, and it is false on contest and
// system collections, so contest entries keep going to review.
export function submissionStatus(
  permission: Pick<
    CollectionContributorPermissionFlags,
    'writeReview' | 'manage' | 'isOwner' | 'isCollaborator'
  >
): CollectionItemStatus {
  const vouchedFor = permission.manage || permission.isOwner || permission.isCollaborator;
  return permission.writeReview && !vouchedFor
    ? CollectionItemStatus.REVIEW
    : CollectionItemStatus.ACCEPTED;
}

/**
 * Whether a viewer may see a collection's own details (name, description, owner, settings). Unlike
 * item reads (`canReadCollectionItems`), write (not writeReview) counts: this is metadata, not items.
 */
export function canSeeCollectionDetails(
  permission: Pick<CollectionContributorPermissionFlags, 'read' | 'write' | 'manage'>
) {
  return permission.read || permission.write || permission.manage;
}

export function createEmptyPermissions(collectionId: number): CollectionContributorPermissionFlags {
  return {
    collectionId,
    read: false,
    write: false,
    writeReview: false,
    manage: false,
    follow: false,
    isContributor: false,
    isCollaborator: false,
    collaborationDisabled: false,
    archived: false,
    isOwner: false,
    publicCollection: false,
    followPermissions: [],
    collectionType: null,
    collectionMode: null,
  };
}

type CollectionForPermission = {
  id: number;
  name: string;
  description?: string;
  read: CollectionReadConfiguration;
  userId: number;
  write: CollectionWriteConfiguration;
  imageId?: number;
  type?: CollectionType;
  mode?: CollectionMode | null;
  archivedAt?: Date | null;
};

export const getUserCollectionsWithPermissions = async <
  TSelect extends Prisma.CollectionSelect = Prisma.CollectionSelect
>({
  input,
}: {
  input: GetAllUserCollectionsInputSchema & { userId: number };
}) => {
  const {
    userId,
    permission,
    contributingOnly = true,
    includeActiveContests = false,
    excludeArchived = false,
    contestModelId,
  } = input;
  let { permissions = [] } = input;
  // By default, owned collections will be always returned
  const AND: Prisma.Sql[] = [];
  const SELECT: Prisma.Sql = Prisma.raw(
    `SELECT c."id", c."name", c."description", c."read", c."userId", c."write", c."imageId", c."type", c."mode", c."archivedAt", c."createdAt", c."updatedAt"`
  );

  // The "Save to collection" picker passes this to drop archived collections from every branch;
  // management surfaces (MyCollections) leave it off so the owner can still see and unarchive them.
  const excludeArchivedFilter = excludeArchived
    ? Prisma.sql`AND c."archivedAt" IS NULL`
    : Prisma.empty;
  // Profile folders live on the profile, never in My Collections or the save picker.
  const excludeFolders = Prisma.sql`AND c."mode" IS DISTINCT FROM ${CollectionMode.Folder}::"CollectionMode"`;

  if (input.type) {
    AND.push(Prisma.sql`(c."type" = ${input.type}::"CollectionType" OR c."type" IS NULL)`);
  }

  // When surfacing active contests, Contest-mode collections must come ONLY through the
  // ownership+window-gated branch below — never via the contributor/public-read branches, which
  // carry no ownership or submission-window check and would leak followed or closed contests into
  // the picker for models the user doesn't own. Off for non-model callers, leaving the normal
  // follow flow untouched. Owned contests still surface via the owned-collections branch (query 1).
  const excludeContests = includeActiveContests
    ? Prisma.sql`AND c."mode" IS DISTINCT FROM ${CollectionMode.Contest}::"CollectionMode"`
    : Prisma.empty;

  const queries: Prisma.Sql[] = [
    Prisma.sql`(
      ${SELECT}
      FROM "Collection" c
      WHERE "userId" = ${userId}
        ${AND.length > 0 ? Prisma.sql`AND ${Prisma.join(AND, ',')}` : Prisma.sql``}
        ${excludeArchivedFilter}
          ${excludeFolders}

    )`,
  ];

  if (
    permissions &&
    permissions.includes(CollectionContributorPermission.ADD) &&
    !contributingOnly
  ) {
    queries.push(Prisma.sql`
      ${SELECT}
      FROM "Collection" c
      WHERE "write" = ${CollectionWriteConfiguration.Public}::"CollectionWriteConfiguration"
          ${AND.length > 0 ? Prisma.sql`AND ${Prisma.join(AND, ',')}` : Prisma.sql``}
          ${excludeArchivedFilter}
          ${excludeFolders}
    `);
  }

  if (
    permissions &&
    permissions.includes(CollectionContributorPermission.VIEW) &&
    !contributingOnly
  ) {
    // Even with view permission we don't really
    // want to return unlisted unless the user is a contributor
    // with that permission
    queries.push(Prisma.sql`
      ${SELECT}
      FROM "Collection" c
      WHERE "read" = ${CollectionReadConfiguration.Public}::"CollectionReadConfiguration"
        ${AND.length > 0 ? Prisma.sql`AND ${Prisma.join(AND, ',')}` : Prisma.sql``}
        ${excludeContests}
        ${excludeArchivedFilter}
          ${excludeFolders}

    `);
  }

  permissions = [...permissions, permission].filter(isDefined);

  if (permissions.length > 0) {
    queries.push(Prisma.sql`(
        ${SELECT}
        FROM "CollectionContributor" AS cc
        JOIN "Collection" AS c ON c."id" = cc."collectionId"
        WHERE cc."userId" = ${userId}
          AND cc."permissions" && ARRAY[${Prisma.raw(
            permissions.map((p) => `'${p}'`).join(',')
          )}]::"CollectionContributorPermission"[]
          AND cc."collectionId" IS NOT NULL
          ${AND.length > 0 ? Prisma.sql`AND ${Prisma.join(AND, ',')}` : Prisma.sql``}
          ${excludeContests}
          ${excludeArchivedFilter}
          ${excludeFolders}
    )`);
  }

  // Active-window contest collections the user can submit to for review WITHOUT following first.
  // Contest + Review-write + Public-read, with a real submission window that is open RIGHT NOW.
  // A defined, in-future submissionEndDate is REQUIRED: without it we'd surface every windowless
  // contest ever created (old contests / daily challenges store no submission dates). Start date,
  // if present, must have passed. Kept independent of contributor joins so it also surfaces
  // contests the user hasn't joined; UNION de-dupes any that already appear via the branches above.
  // Gated on the user owning the target model: you can only submit your own models to a contest,
  // so a non-owned model (or an absent contestModelId) fails closed and surfaces nothing.
  if (includeActiveContests && contestModelId) {
    queries.push(Prisma.sql`(
        ${SELECT}
        FROM "Collection" c
        WHERE c."mode" = ${CollectionMode.Contest}::"CollectionMode"
          AND c."write" = ${CollectionWriteConfiguration.Review}::"CollectionWriteConfiguration"
          AND c."read" = ${CollectionReadConfiguration.Public}::"CollectionReadConfiguration"
          AND c."metadata"->>'submissionEndDate' IS NOT NULL
          AND (c."metadata"->>'submissionEndDate')::timestamptz >= now()
          AND (
            c."metadata"->>'submissionStartDate' IS NULL
            OR (c."metadata"->>'submissionStartDate')::timestamptz <= now()
          )
          AND EXISTS (
            SELECT 1 FROM "Model" m
            WHERE m."id" = ${contestModelId} AND m."userId" = ${userId}
          )
          ${AND.length > 0 ? Prisma.sql`AND ${Prisma.join(AND, ',')}` : Prisma.sql``}
          ${excludeArchivedFilter}
          ${excludeFolders}
        LIMIT 100
    )`);
  }

  // Moved to using raw queries because of huge performance issues with Prisma.
  // Now we're doing Unions which makes it faster
  const db = await getDbWithoutLag('userCollections', userId);
  const collections = await db.$queryRaw<CollectionForPermission[]>`
    ${Prisma.join(queries, ' UNION ')}
  `;

  const servableCovers = await getServableCoverCollectionIds(
    collections.flatMap((c) =>
      c.imageId != null
        ? [{ collectionId: c.id, collectionOwnerId: c.userId, imageId: c.imageId }]
        : []
    ),
    { id: userId },
    db
  );
  const collectionImageIds = collections
    .filter((c) => servableCovers.has(c.id))
    .map((c) => c.imageId)
    .filter(isDefined);

  const images =
    collectionImageIds.length > 0
      ? await dbRead.image.findMany({
          where: {
            id: {
              in: collectionImageIds,
            },
          },
          // The blocks collections route gates covers on these (`PublicCollectionImageFields`).
          select: {
            ...imageSelect,
            poi: true,
            minor: true,
            acceptableMinor: true,
            tosViolation: true,
          },
        })
      : [];

  const collectionTags = await dbRead.tagsOnCollection.findMany({
    where: {
      collectionId: {
        in: collections.map((c) => c.id),
      },
    },
    include: {
      tag: true,
    },
  });

  // Someone else's collection needs to say whose it is — two people can name a collection the
  // same thing, and the picker offers collections the user neither owns nor follows.
  const ownerIds = Array.from(
    new Set(collections.map((c) => c.userId).filter((id) => id !== userId))
  );
  const ownerUsernames = new Map(
    ownerIds.length
      ? (
          await dbRead.user.findMany({
            where: { id: { in: ownerIds } },
            select: { id: true, username: true },
          })
        ).map((owner) => [owner.id, owner.username])
      : []
  );

  // Return user collections first && add isOwner  property
  return collections
    .map((collection) => ({
      ...collection,
      isOwner: collection.userId === userId,
      ownerUsername: ownerUsernames.get(collection.userId) ?? null,
      image: images.find((i) => i.id === collection.imageId),
      tags: collectionTags
        .filter((t) => t.collectionId === collection.id)
        .map((t) => ({
          ...t.tag,
          filterableOnly: t.filterableOnly,
        })),
    }))
    .sort(({ userId: collectionUserId }) => (userId === collectionUserId ? -1 : 1));
};

export const getCollectionById = async ({
  input,
  viewer,
}: {
  input: GetByIdInput;
  /** Who the cover is shown to. Without one the cover is judged as for a stranger. */
  viewer?: { id?: number; isModerator?: boolean } | null;
}) => {
  const { id } = input;
  const db = await getDbWithoutLag('collection', id);
  // `kysely-hot-reads-10` picks the path once per call: the Prisma read, or its one-statement Kysely
  // twin on the matching pool (the primary when the lag check chose the primary, else the replica).
  const collection = (await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_10))
    ? await readCollectionByIdViaKysely(kyselyMatching(db), id)
    : await readCollectionByIdViaPrisma(db, id);
  if (!collection) throw throwNotFoundError(`No collection with id ${id}`);

  const coverServable =
    !!collection.image &&
    (
      await getServableCoverCollectionIds(
        [
          {
            collectionId: collection.id,
            collectionOwnerId: collection.userId,
            imageId: collection.image.id,
          },
        ],
        viewer,
        db
      )
    ).has(collection.id);

  return {
    ...collection,
    nsfwLevel: collection.nsfwLevel as NsfwLevel,
    /** A cover is stored but this viewer may not see it; an edit must not clear it. */
    coverHidden: !!viewer && !!collection.image && !coverServable,
    image:
      collection.image && coverServable
        ? {
            ...collection.image,
            nsfwLevel: collection.image.nsfwLevel as NsfwLevel,
            meta: collection.image.meta as ImageMetaProps | null,
          }
        : null,
    metadata: (collection.metadata ?? {}) as CollectionMetadataSchema,
    tags: collection.tags.map((t) => ({
      ...t.tag,
      filterableOnly: t.filterableOnly,
    })),
  };
};

/** The reviewer the counts are for, as the review listing reads them: `credentialViews(ctx)`. */
export type ReviewCountViewer = { id: number; asOwner: boolean; asModerator: boolean };

const reviewCountExclusions = (levels: number, viewer: ReviewCountViewer) =>
  resolveReviewQueueExclusions({
    levels,
    viewerId: viewer.asOwner ? viewer.id : undefined,
    isModerator: viewer.asModerator,
  });

/** `levels`: what the requesting domain can serve, `domainServableLevels(ctx)`. */
export async function getPendingReviewCount(
  collectionId: number,
  levels: number,
  viewer: ReviewCountViewer
) {
  const exclusions = await reviewCountExclusions(levels, viewer);
  const [row] = await dbRead.$queryRaw<{ pending: number }[]>`
    SELECT count(*)::int AS pending
    FROM "CollectionItem" ci
    WHERE ci."collectionId" = ${collectionId}
      AND ci."status" = ${CollectionItemStatus.REVIEW}::"CollectionItemStatus"
      AND ${reviewQueueVisibleTargetSql(levels, exclusions)}
  `;
  return Number(row?.pending ?? 0);
}

/**
 * How many submissions are waiting on this user, per collection, for the badge on the user menu's
 * My Collections entry and on each row of the collections sidebar.
 *
 * One grouped query rather than one per collection: `getPendingReviewCount` answers for a single
 * collection, and this runs for every signed-in user on every session (it rides on
 * `user.checkNotifications` — see the handler). Calling that one in a loop would be a round trip
 * per owned collection, and the median user owns two while the largest owns 757.
 *
 * Deliberately unfiltered by `CollectionMode`. Contest collections are 96% of everything pending
 * on prod and are reviewed through the same `/collections/[id]/review` page, so a mode filter here
 * would blank the badge for nearly every queue that exists.
 *
 * `MANAGE` is the same permission the `Review N` button on the collection page is gated on, so the
 * badge can never point at a queue the viewer cannot open. Note that `MANAGE` is nearly universal
 * in `CollectionContributor` (1.8M rows) because creating a collection writes a self-row; only 135
 * rows across 66 users are non-owner. The contributor branch is small; the owner branch does the
 * work.
 *
 * Prod covers the `(collectionId, status)` filter with `CollectionItem_collectionId_status_covered`
 * (`(collectionId, status, createdAt DESC) INCLUDE (...)`), both equality columns in the Index
 * Cond. `reviewQueueVisibleTargetSql` then adds a primary-key lookup or two per pending row, so
 * cost grows with pending rows, not collection size.
 * That index is NOT in `schema.full.prisma`, so an environment built from the schema alone does
 * not have it and this query will be slower there. That is known, not a regression.
 *
 * Not cached: it runs once per page load (`checkNotifications` is `staleTime: Infinity`) and on
 * explicit invalidation after a review action, never on a poll.
 */
export async function getPendingCollectionReviewCounts({
  userId,
  levels,
  views,
}: {
  userId: number;
  /** What the requesting domain can serve, `domainServableLevels(ctx)`. */
  levels: number;
  /** `credentialViews(ctx)`. */
  views: { asOwner: boolean; asModerator: boolean };
}) {
  const exclusions = await reviewCountExclusions(levels, { id: userId, ...views });
  const rows = await dbRead.$queryRaw<{ collectionId: number; pending: number }[]>`
    SELECT ci."collectionId", count(*)::int AS pending
    FROM "CollectionItem" ci
    WHERE ci."status" = ${CollectionItemStatus.REVIEW}::"CollectionItemStatus"
      AND ci."collectionId" IN (
        SELECT c."id" FROM "Collection" c WHERE c."userId" = ${userId}
        UNION
        SELECT cc."collectionId" FROM "CollectionContributor" cc
         WHERE cc."userId" = ${userId}
           AND ${CollectionContributorPermission.MANAGE}::"CollectionContributorPermission"
               = ANY(cc."permissions")
      )
      AND ${reviewQueueVisibleTargetSql(levels, exclusions)}
    GROUP BY ci."collectionId"
  `;

  const byCollection: Record<number, number> = {};
  let total = 0;
  for (const row of rows) {
    const pending = Number(row.pending);
    byCollection[Number(row.collectionId)] = pending;
    total += pending;
  }

  return { total, byCollection };
}

// Archiving keeps the collection readable but drops it out of the "Save to collection" picker
// and blocks new entries; unarchiving clears the timestamp. Scoped to the owner (moderators
// exempt) so a direct call can't archive someone else's collection even though the router
// already gates on ownership. Bookmark collections (a user's Liked/Favorites) are refused: the
// UI offers no archive toggle for them, so archiving one via a direct call would strand it with
// no in-product way back.
export const setCollectionArchived = async ({
  id,
  archived,
  userId,
  isModerator,
}: SetCollectionArchivedInput & { userId: number; isModerator?: boolean }) => {
  const collection = await dbRead.collection.findUnique({
    where: { id },
    select: { id: true, userId: true, mode: true },
  });
  if (!collection || (!isModerator && collection.userId !== userId))
    throw throwNotFoundError(`No collection with id ${id}`);
  if (collection.mode === CollectionMode.Bookmark)
    throw throwBadRequestError('Bookmark collections cannot be archived.');

  await dbWrite.collection.update({
    where: { id },
    data: { archivedAt: archived ? new Date() : null },
  });

  await collectionsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);
  await preventReplicationLag('collection', id);

  return { id, archived };
};

const inputToCollectionType = {
  modelId: CollectionType.Model,
  articleId: CollectionType.Article,
  imageId: CollectionType.Image,
  postId: CollectionType.Post,
  model3dId: CollectionType.Model3D,
} as const;

/** The collection type an image item belongs in: a song only in a playlist, a picture or video not. */
export async function imageCollectionType(imageId: number) {
  const image = await dbRead.image.findUnique({ where: { id: imageId }, select: { type: true } });
  return image?.type === MediaType.audio ? CollectionType.Music : CollectionType.Image;
}

/** Playlists and the songs in them are for `music` flag holders and moderators only. */
export function assertCanUseMusicCollections(
  canUseMusic: boolean | undefined,
  isModerator: boolean | undefined
) {
  if (!canUseMusic && !isModerator) throw throwAuthorizationError(SONGS_UNAVAILABLE_MESSAGE);
}

/** `assertCanUseMusicCollections` when any of `imageIds` is a song. */
async function assertCanSaveSongs(
  imageIds: number[],
  canUseMusic: boolean | undefined,
  isModerator: boolean | undefined
) {
  if (canUseMusic || isModerator || !imageIds.length) return;
  const song = await dbRead.image.findFirst({
    where: { id: { in: imageIds }, type: MediaType.audio },
    select: { id: true },
  });
  if (song) assertCanUseMusicCollections(canUseMusic, isModerator);
}

/**
 * Apply a collection's configured `metadata.autoTagId` to the images just added to it.
 *
 * Runs AFTER the write and independently of `CollectionItemStatus`, so a submission
 * awaiting review is tagged the same as an accepted one — the point is to mark what was
 * submitted, not what a moderator kept.
 *
 * Takes the metadata rather than a collection id: both callers already hold the
 * collection in scope, and re-reading it would add a query to every image submission on
 * the site for a field almost no collection sets.
 *
 * `insertTagsOnImageNew` handles cache busting and the search-index push that feed
 * filtering depends on, so nothing else needs syncing here.
 *
 * Never throws into the caller: a failed tag must not fail (or roll back) the
 * submission itself.
 */
async function applyCollectionAutoTag(
  metadata: CollectionMetadataSchema | null | undefined,
  imageIds: number[]
) {
  const tagId = metadata?.autoTagId;
  if (!tagId || !imageIds.length) return;

  try {
    // Defense in depth. `upsertCollection` already restricts `autoTagId` to moderators,
    // because nothing in the save path validates that the submitter OWNS the images —
    // so a self-owned collection plus someone else's imageIds would otherwise write tags
    // onto a stranger's content. A moderated tag is the sharp end of that: it drives
    // `updateImageNsfwLevels` and could push another user's image out of view.
    //
    // Tested against `getModeratedTags()` — what `updateImageNsfwLevels` itself gates on.
    // `Tag.type === 'Moderation'` is NOT the same set: it misses ~37 prod tags that are
    // moderated via `nsfwLevel > PG` or by inheriting a Parent edge, so checking type
    // would look like a guard while letting all of them through.
    //
    // Resolved through `applyTagRules` FIRST, because a TagsOnTags rule can rewrite a
    // permitted tag into a moderated one (~36 such rules in prod) — checking the raw
    // `autoTagId` would pass while a moderated row still lands. Test what actually gets
    // written, not what was configured. Both lookups are in-proc memoized.
    const resolved = await applyTagRules(
      imageIds.map((imageId) => ({ imageId, tagId, source: 'User' as const }))
    );
    const moderatedTagIds = await getModeratedTags().then((tags) => tags.map((t) => t.id));
    const offending = resolved.find((t) => moderatedTagIds.includes(t.tagId));
    if (offending) {
      logToAxiom({
        type: 'warning',
        name: 'collection-auto-tag-refused',
        message: 'autoTagId resolves to a moderated tag',
        tagId,
        resolvedTagId: offending.tagId,
      });
      return;
    }

    await insertTagsOnImageNew(
      [...new Set(imageIds)].map((imageId) => ({
        imageId,
        tagId,
        source: 'User' as const,
        confidence: 100,
        automated: true,
      }))
    );
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'collection-auto-tag-failed',
      message: (error as Error).message,
      tagId,
      imageIds: imageIds.slice(0, 20),
    });
  }
}

type SubmissionNotifyCollection = { id: number; name: string; userId: number };

// Callers have already committed the item write, so nothing here may throw: an error for a submit
// that succeeded gets retried, and double-submits.
async function notifyCollectionSubmissionReceived({
  collections,
  submitterId,
}: {
  collections: SubmissionNotifyCollection[];
  submitterId: number;
}) {
  if (collections.length === 0) return;
  const collectionIds = collections.map((c) => c.id);

  try {
    const [managers, judges] = await Promise.all([
      dbRead.collectionContributor.findMany({
        where: {
          collectionId: { in: collectionIds },
          permissions: { has: CollectionContributorPermission.MANAGE },
        },
        select: { collectionId: true, userId: true },
      }),
      // Every challenge entry collection is owned by a judge's user account
      // (resolveChallengeCollectionOwnerId), so without this each entry notifies the judge.
      dbRead.challengeJudge.findMany({ select: { userId: true } }),
    ]);
    const judgeUserIds = new Set(judges.map((j) => j.userId));

    await Promise.all(
      collections.map((collection) => {
        const recipients = uniq([
          collection.userId,
          ...managers.filter((m) => m.collectionId === collection.id).map((m) => m.userId),
        ]).filter((id) => id !== submitterId && !judgeUserIds.has(id));
        if (recipients.length === 0) return;

        return createNotification({
          userIds: recipients,
          type: 'collection-submission-received',
          category: NotificationCategory.Update,
          key: `collection-submission-received:${collection.id}:${crypto.randomUUID()}`,
          details: { collectionId: collection.id, collectionName: collection.name },
        });
      })
    );
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'collection-submission-notify-failed',
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      collectionIds,
    });
  }
}

/**
 * Adds or re-tags collection entries. With `withheld`, an ACCEPTED image entry is inserted only if
 * the image is not withheld from that moderator, read in the write itself; an entry already there
 * for such an image is only re-tagged. Returns the collections whose entry that check left out
 * (`withheld`), the entries this statement inserted (`inserted`, with the row id), and those that
 * were already there (`present`). A collection in none of them has no entry: the write dropped it.
 */
export function upsertCollectionItemsQuery(
  {
    itemKey,
    data,
    managedCollectionIds,
    withheld,
  }: {
    itemKey: CollectionItemKey;
    data: object[];
    managedCollectionIds: number[];
    withheld?: { csamReview: boolean };
  },
  db: Pick<Prisma.TransactionClient, '$queryRaw'> = dbWrite
) {
  const key = Prisma.raw(`"${itemKey}"`);
  const isCategoryTag = (collectionId: Prisma.Sql, tagId: Prisma.Sql) => Prisma.sql`EXISTS (
    SELECT 1 FROM "TagsOnCollection" tc
    WHERE tc."collectionId" = ${collectionId} AND tc."tagId" = ${tagId} AND NOT tc."filterableOnly"
  )`;
  // Who may change an existing entry's tag, and only off no tag or a category tag.
  const mayRetag = (item: string, row: string) => {
    const [i, r] = [Prisma.raw(item), Prisma.raw(row)];
    return Prisma.sql`(
      ${i}."addedById" = ${r}."addedById"
      OR ${i}."collectionId" = ANY(${managedCollectionIds}::int[])
    ) AND (${i}."tagId" IS NULL OR ${isCategoryTag(
      Prisma.sql`${i}."collectionId"`,
      Prisma.sql`${i}."tagId"`
    )})`;
  };
  // Only no tag or one of the collection's category tags is written from here. Any other tag (a
  // system tag, on the collection as filterableOnly or not on it at all) only reaches this as an
  // entry's stored tag sent back, which the re-tag keeps anyway, so dropping the row writes the
  // same; on a stale read it stops that tag landing on a new or since-cleared entry.
  const writableTag = Prisma.sql`(v."tagId" IS NULL OR ${isCategoryTag(
    Prisma.sql`v."collectionId"`,
    Prisma.sql`v."tagId"`
  )})`;

  return db.$queryRaw<UpsertedCollectionItem[]>`
    WITH v AS MATERIALIZED (
      SELECT r.*, ${
        withheld
          ? Prisma.raw(
              `(r."status" <> 'ACCEPTED' OR ${notWithheldImageSql('r."imageId"', withheld)})`
            )
          : Prisma.raw('true')
      } AS "allowed"
      FROM jsonb_to_recordset(${JSON.stringify(data)}::jsonb) AS r(
        "collectionId" INTEGER,
        "addedById" INTEGER,
        "status" "CollectionItemStatus",
        ${key} INTEGER,
        "tagId" INTEGER
      )
    ), written AS (
      INSERT INTO "CollectionItem" ("collectionId", "addedById", "status", ${key}, "tagId")
      SELECT v."collectionId", v."addedById", v."status", v.${key}, v."tagId"
      FROM v
      WHERE v."allowed" AND ${writableTag}
      ON CONFLICT ("collectionId", ${key})
        WHERE ${key} IS NOT NULL
        DO UPDATE SET "tagId" = EXCLUDED."tagId"
        WHERE ${mayRetag('"CollectionItem"', 'EXCLUDED')}
      -- xmax is 0 only on a row this INSERT created, not on one its ON CONFLICT updated.
      RETURNING "id", "collectionId", ("xmax" = 0) AS "inserted"
    ), retagged AS (
      -- An UPDATE, never an INSERT: an entry gone since the snapshot is not written back.
      UPDATE "CollectionItem" ci SET "tagId" = v."tagId"
      FROM v
      WHERE NOT v."allowed"
        AND ci."collectionId" = v."collectionId" AND ci.${key} = v.${key}
        AND ${writableTag}
        AND ${mayRetag('ci', 'v')}
    )
    SELECT v."collectionId", NULL::int AS "id", 'withheld' AS "outcome" FROM v
    WHERE NOT v."allowed" AND NOT EXISTS (
      SELECT 1 FROM "CollectionItem" ci
      WHERE ci."collectionId" = v."collectionId" AND ci.${key} = v.${key}
    )
    UNION ALL
    SELECT w."collectionId", w."id", 'inserted' FROM written w WHERE w."inserted"
    UNION ALL
    -- An entry already there, or one a concurrent save inserted that ON CONFLICT updated. Matches
    -- written rows on collectionId alone, which holds only while a save writes one item per collection.
    SELECT v."collectionId", NULL::int, 'present' FROM v
    WHERE EXISTS (
      SELECT 1 FROM "CollectionItem" ci
      WHERE ci."collectionId" = v."collectionId" AND ci.${key} = v.${key}
    ) OR EXISTS (
      SELECT 1 FROM written w WHERE w."collectionId" = v."collectionId" AND NOT w."inserted"
    );
  `;
}

export type UpsertedCollectionItem =
  | { collectionId: number; id: null; outcome: 'withheld' | 'present' }
  | { collectionId: number; id: number; outcome: 'inserted' };

/**
 * Adds ACCEPTED image entries for a moderator, each only if the image is not withheld from them,
 * read in the write itself. Returns the images it added.
 */
export async function insertAcceptedImageItemsNotWithheld(
  {
    collectionId,
    userId,
    tagId,
    imageIds,
    csamReview,
  }: {
    collectionId: number;
    userId: number;
    tagId?: number | null;
    imageIds: number[];
    csamReview: boolean;
  },
  db: Kysely<DB> = kyselyWrite
) {
  const { rows } = await sql<{ imageId: number }>`
    INSERT INTO "CollectionItem"
      ("collectionId", "addedById", "status", "reviewedAt", "reviewedById", "tagId", "imageId")
    SELECT ${collectionId}, ${userId}, 'ACCEPTED', now(), ${userId}, ${tagId ?? null}, v."imageId"
    FROM unnest(${imageIds}::int[]) AS v("imageId")
    WHERE ${sql.raw(notWithheldImageSql('v."imageId"', { csamReview }))}
    ON CONFLICT DO NOTHING
    RETURNING "imageId"
  `.execute(db);
  return rows.map((r) => r.imageId);
}

export const saveItemInCollections = async ({
  input: {
    collections: upsertCollectionItems,
    type,
    userId,
    isModerator,
    csamReview = false,
    removeFromCollectionIds,
    canAccessUserChallenges,
    canUseMusic,
    folderAccess,
    ownerView,
    impersonatedBy,
    ...input
  },
}: {
  input: AddCollectionItemInput & {
    userId: number;
    isModerator?: boolean;
    csamReview?: boolean;
    canAccessUserChallenges?: boolean;
    canUseMusic?: boolean;
    folderAccess?: FolderWriteAccess;
    impersonatedBy: number | null | undefined;
    /** `credentialViews(ctx).asOwner`, for the added image's visibility check. */
    ownerView: boolean;
  };
}) => {
  // By value, not key presence: `{ modelId: undefined, imageId: 5 }` passes the schema refine.
  const itemKey = (
    Object.keys(inputToCollectionType) as (keyof typeof inputToCollectionType)[]
  ).find((key) => input[key] != null);
  if (!itemKey) throw throwBadRequestError(`We don't know the type of thing you're adding`);
  // Safeguard against duppes.
  upsertCollectionItems = uniqBy(upsertCollectionItems, 'collectionId');
  removeFromCollectionIds = uniq(removeFromCollectionIds);

  const collections = await dbRead.collection.findMany({
    select: collectionWithoutImageSelect,
    where: {
      id: { in: upsertCollectionItems.map((c) => c.collectionId) },
    },
  });

  if (itemKey && inputToCollectionType.hasOwnProperty(itemKey)) {
    const type =
      itemKey === 'imageId'
        ? await imageCollectionType(input.imageId as number)
        : inputToCollectionType[itemKey];
    if (type === CollectionType.Music) assertCanUseMusicCollections(canUseMusic, isModerator);
    // check if all collections match the Model type
    const filteredCollections = collections.filter((c) => c.type === type || c.type == null);

    if (filteredCollections.length !== upsertCollectionItems.length) {
      throw throwBadRequestError('Collection type mismatch');
    }
  }

  const itemType = inputToCollectionType[itemKey];
  await assertFolderWriteAllowed({
    collectionIds: upsertCollectionItems.map((c) => c.collectionId),
    collections,
    userId,
    access: folderAccess,
    items: { type: itemType, ids: [input[itemKey] as number] },
  });
  await assertFolderWriteAllowed({
    collectionIds: removeFromCollectionIds,
    userId,
    access: folderAccess,
  });

  // validateContestCollectionEntry has no model3dIds leg, so an entry would skip every contest gate.
  if (itemKey === 'model3dId' && collections.some((c) => c.mode === CollectionMode.Contest)) {
    throw throwBadRequestError('3D models cannot be entered into contest collections');
  }
  if (collections.some((c) => c.type === CollectionType.Music))
    assertCanUseMusicCollections(canUseMusic, isModerator);
  // Playlists are plain lists of songs: no contest gates cover them.
  if (
    collections.some((c) => c.type === CollectionType.Music && c.mode === CollectionMode.Contest)
  ) {
    throw throwBadRequestError('Playlists cannot be contests');
  }

  // Every collection this request touches, in one lookup — the adds need it to spot no-op re-submissions
  // (below) and the removes need each item's id and author. Keyed on the item column alone: `input` also
  // carries `note`, and spreading it into the filter made a save-with-note silently match nothing.
  const touchedCollectionIds = uniq([
    ...upsertCollectionItems.map((c) => c.collectionId),
    ...removeFromCollectionIds,
  ]);
  // Batch fetch all permissions upfront instead of in the loop (N queries → 1 query), adds and removes
  // together — they're one round trip over the same table whether or not this request does both.
  const permissionsArray = await getUserCollectionPermissionsByIds({
    ids: touchedCollectionIds,
    userId,
    isModerator,
  });
  const permissionsMap = new Map(permissionsArray.map((p) => [p.collectionId, p]));
  // An add to a collection the caller can't write is dropped before anything below looks at it: the
  // checks that follow differ by whether the item is already there, and must not answer that for
  // someone who couldn't have written it.
  const canWrite = (collectionId: number) => {
    const permission = permissionsMap.get(collectionId);
    return !!permission && (permission.write || permission.writeReview);
  };
  upsertCollectionItems = upsertCollectionItems.filter((c) => canWrite(c.collectionId));
  const writableCollections = collections.filter((c) => canWrite(c.id));

  // An entry this item just gained, lost or had its tag changed reads from the primary, so a stale
  // replica row cannot unlock a tag the entry no longer holds.
  const lagDbs = await Promise.all(
    touchedCollectionIds.map((id) =>
      getDbWithoutLag('collectionItem', collectionItemLagId(id, itemKey, input[itemKey]))
    )
  );
  const existingItemsDb = lagDbs.includes(dbWrite) ? dbWrite : dbRead;
  const existingItems = await existingItemsDb.collectionItem.findMany({
    where: { collectionId: { in: touchedCollectionIds }, [itemKey]: input[itemKey] },
    select: { id: true, collectionId: true, tagId: true, addedById: true, note: true },
  });
  const existingItemsByCollection = new Map(existingItems.map((item) => [item.collectionId, item]));

  // Collections the item is ALREADY in with the same tag — the upsert below writes nothing for these.
  // Callers may send the item's whole desired membership rather than just the additions, and re-running
  // the contest gates on an existing entry fails the save to an UNRELATED collection as soon as one of
  // those entries sits in a contest whose submission window has closed (or whose per-user cap it already
  // counts against). A tag CHANGE is a real write, so it still validates. Only for an entry the caller
  // added or a collection whose items they can read: skipping the gates otherwise would tell a
  // submit-only caller whether someone else's item is already in.
  const unwrittenCollectionIds = new Set(
    upsertCollectionItems
      .filter((upsert) => {
        const item = existingItemsByCollection.get(upsert.collectionId);
        return (
          item &&
          (upsert.tagId ?? null) === (item.tagId ?? null) &&
          (item.addedById === userId ||
            canReadCollectionItems(permissionsMap.get(upsert.collectionId)))
        );
      })
      .map((upsert) => upsert.collectionId)
  );

  // Before the contest gates: they can charge an entry fee.
  if (upsertCollectionItems.some((upsert) => !unwrittenCollectionIds.has(upsert.collectionId))) {
    await assertCollectionItemsVisibleToViewer({
      itemKey,
      ids: [input[itemKey] as number],
      userId,
      isModerator,
      ownerView,
    });
  }

  // Before the contest gates too: they can charge an entry fee.
  if (
    isModerator &&
    input.imageId != null &&
    upsertCollectionItems.some(
      (upsert) =>
        !unwrittenCollectionIds.has(upsert.collectionId) &&
        submissionStatus(permissionsMap.get(upsert.collectionId)!) === CollectionItemStatus.ACCEPTED
    )
  )
    await assertMayLoosenImages([input.imageId], { csamReview });

  // Check if any contest collections are involved and validate ONCE
  const contestCollections = writableCollections.filter(
    (c) => c.mode === CollectionMode.Contest && !unwrittenCollectionIds.has(c.id)
  );
  if (contestCollections.length > 0) {
    // Validate once for all contest collections instead of in the loop
    for (const contestCollection of contestCollections) {
      await validateContestCollectionEntry({
        metadata: (contestCollection.metadata ?? {}) as CollectionMetadataSchema,
        collectionId: contestCollection.id,
        userId,
        isModerator,
        canAccessUserChallenges,
        impersonatedBy,
        [`${itemKey}s`]: [input[itemKey]],
        deferEntryFeeCharge: true,
      });
    }
  }

  // Check if any featured collections are involved and validate ONCE
  const featuredCollections = writableCollections.filter(
    (c) =>
      c.userId === -1 && !c.mode && c.name.includes('Featured') && !unwrittenCollectionIds.has(c.id)
  );
  if (featuredCollections.length > 0) {
    // Validate once for all featured collections instead of in the loop
    await validateFeaturedCollectionEntry({
      [`${itemKey}s`]: [input[itemKey]],
    });
  }

  // Submitting to a collection you don't already follow follows it — but that's a side effect of the
  // entry landing, so it's collected here and applied after the write. Doing it inline left a user
  // following collections they never joined whenever the save went on to write nothing (no write
  // permission on any of them, or the empty-transaction guard below).
  const followCollectionIds: number[] = [];

  const data = (
    await Promise.all(
      upsertCollectionItems.map(async (upsertCollection) => {
        const { collectionId, tagId } = upsertCollection;
        const collection = collections.find((c) => c.id === collectionId);

        if (!collection) {
          return null;
        }

        const inputTags = collection.tags?.filter((t) => !t.filterableOnly);

        if (
          inputTags.length > 0 &&
          !tagId &&
          !(collection.metadata as CollectionMetadataSchema)?.disableTagRequired
        ) {
          throw throwBadRequestError('Collection requires a tag');
        }

        if (collection.tags.length === 0 && tagId) {
          throw throwBadRequestError('Provided tag is not part of this collection');
        }

        if (
          collection.tags.length > 0 &&
          tagId &&
          !collection.tags.some((t) => t.tag.id === tagId)
        ) {
          throw throwBadRequestError('Provided tag is not part of this collection');
        }

        // A system tag (filterableOnly) is set by the platform, never chosen. The pickers offer an
        // entry its current system tag back, so one is let through only for an entry in this
        // collection already holding a system tag, which the write below keeps (`keepsTag`).
        const storedTagId = existingItemsByCollection.get(collectionId)?.tagId;
        const holdsSystemTag =
          storedTagId != null && !inputTags.some((t) => t.tag.id === storedTagId);
        if (tagId && !inputTags.some((t) => t.tag.id === tagId) && !holdsSystemTag) {
          throw throwBadRequestError('Provided tag is not part of this collection');
        }

        // Use batched permissions instead of individual query
        const permission = permissionsMap.get(collectionId);
        if (!permission) {
          return null;
        }

        if (!permission.writeReview && !permission.write) {
          return null;
        }

        // Queued rather than written: applied once the entry is actually in. `follow`/`manage` is what
        // addContributorToCollection would throw on, and a missing grant must not fail a save that has
        // already succeeded — so an ineligible collection is simply not followed. Skipping anyone who
        // already holds a row also keeps the upsert, which REPLACES permissions, off a collaborator's seat.
        const metadata = (collection.metadata ?? {}) as CollectionMetadataSchema;
        if (
          !permission.isContributor &&
          !permission.isOwner &&
          !metadata?.disableFollowOnSubmission &&
          (permission.follow || permission.manage)
        ) {
          followCollectionIds.push(collectionId);
        }

        const status = submissionStatus(permission);
        // The review queue (getAllCollectionItems) has no Model3D variant, so a pending entry could never be actioned.
        if (itemKey === 'model3dId' && status === CollectionItemStatus.REVIEW) {
          throw throwBadRequestError(
            '3D models cannot be submitted to collections that review entries'
          );
        }

        // An existing entry's tag is changed only by its author or a manager; anyone else's re-save
        // keeps it as it is (the upsert below enforces the same against the row it hits). Not folded
        // into `unwrittenCollectionIds`: skipping the entry checks for an item already there would
        // answer whether it is there.
        // A system tag (one that isn't among the collection's category tags, e.g. judging state) is
        // kept for everyone, as `setCollectionItemsTag` keeps it.
        const existing = existingItemsByCollection.get(collectionId);
        const hasSystemTag =
          existing?.tagId != null && !inputTags.some((t) => t.tag.id === existing.tagId);
        const keepsTag =
          !!existing && (hasSystemTag || (existing.addedById !== userId && !permission.manage));

        return {
          addedById: userId,
          collectionId,
          status,
          [itemKey]: input[itemKey],
          tagId: keepsTag ? existing.tagId : tagId,
        };
      })
    )
  ).filter(isDefined);

  const transactions: ((
    tx: Prisma.TransactionClient
  ) => Prisma.PrismaPromise<Prisma.BatchPayload | UpsertedCollectionItem[]>)[] = [];
  let removedCount = 0;

  if (data.length > 0) {
    transactions.push((tx) =>
      upsertCollectionItemsQuery(
        {
          itemKey,
          data,
          managedCollectionIds: data
            .filter((d) => permissionsMap.get(d.collectionId)?.manage)
            .map((d) => d.collectionId),
          withheld: isModerator && itemKey === 'imageId' ? { csamReview } : undefined,
        },
        tx
      )
    );
  }

  if (removeFromCollectionIds?.length) {
    const removeAllowedCollectionItemIds = removeFromCollectionIds
      .map((collectionId) => {
        const permission = permissionsMap.get(collectionId);
        const item = existingItemsByCollection.get(collectionId);
        if (!permission || !item) {
          return null;
        }

        if (item.addedById !== userId && !permission.isOwner && !permission.manage) {
          // This person shouldn't cannot be removing that item
          return null;
        }

        return item.id;
      })
      .filter(isDefined);

    // The "Add to Collection" modal is the other door into removal, and a delete through it
    // would let the job re-add the image the removal was meant to stop.
    const autoFeatureUserId = await getAutoFeatureUserId();
    const autoFeaturedIds = removeAllowedCollectionItemIds.filter((id) => {
      const item = existingItems.find((i) => i.id === id);
      return !!item && isAutoFeaturedRow(item, autoFeatureUserId);
    });
    const deletableIds = removeAllowedCollectionItemIds.filter(
      (id) => !autoFeaturedIds.includes(id)
    );

    removedCount = removeAllowedCollectionItemIds.length;

    if (autoFeaturedIds.length > 0) {
      transactions.push((tx) =>
        tx.collectionItem.updateMany({
          where: { id: { in: autoFeaturedIds } },
          data: {
            status: CollectionItemStatus.REJECTED,
            reviewedById: userId,
            reviewedAt: new Date(),
          },
        })
      );
    }

    // if we have items to remove, add a deleteMany mutation to the transaction
    if (deletableIds.length > 0) {
      transactions.push((tx) =>
        tx.collectionItem.deleteMany({
          where: { id: { in: deletableIds } },
        })
      );
    }
  }

  // The user requested at least one add or remove, but every item was filtered
  // out by permission/existence checks. Surface this so the UI can show an error
  // instead of a misleading success toast (see ClickUp 868jefmuv).
  if (transactions.length === 0) {
    throw throwAuthorizationError(
      'No changes were made — the selected collection(s) may no longer exist or you may not have permission to modify them.'
    );
  }

  const limitedCollections = collections
    .filter((c) => c.mode !== CollectionMode.Contest)
    .map((c) => ({ id: c.id, metadata: c.metadata as CollectionMetadataSchema | null }))
    .filter((c) => c.metadata?.maxItemsPerUser && data.some((item) => item.collectionId === c.id));
  const [upserted] =
    limitedCollections.length && !isModerator
      ? await withCollectionSubmissionLimits(
          { userId, collections: limitedCollections, items: data },
          async (tx) => {
            const results = [];
            for (const transaction of transactions) results.push(await transaction(tx));
            return results;
          }
        )
      : await dbWrite.$transaction(transactions.map((transaction) => transaction(dbWrite)));
  const upsertedRows = data.length > 0 ? (upserted as UpsertedCollectionItem[]) : [];
  const withheldCollectionIds = upsertedRows
    .filter((r) => r.outcome === 'withheld')
    .map((r) => r.collectionId);
  const feeCharge =
    itemKey === 'imageId' && input.imageId
      ? await chargeSavedContestEntries({
          collectionIds: contestCollections
            .map((c) => c.id)
            .filter((id) =>
              upsertedRows.some((r) => r.collectionId === id && r.outcome !== 'withheld')
            ),
          insertedItemIds: new Map(
            upsertedRows.flatMap((r) => (r.outcome === 'inserted' ? [[r.collectionId, r.id]] : []))
          ),
          imageId: input.imageId,
          userId,
        })
      : { unpaidCollectionIds: [], error: undefined };
  const written = data.filter(
    (d) =>
      !withheldCollectionIds.includes(d.collectionId) &&
      !feeCharge.unpaidCollectionIds.includes(d.collectionId)
  );
  // The save has landed; a flag that cannot be written only leaves the next read on the replica.
  await Promise.all(
    touchedCollectionIds.map((id) =>
      preventReplicationLag(
        'collectionItem',
        collectionItemLagId(id, itemKey, input[itemKey])
      ).catch((error) =>
        logSysRedisFailOpen('write-degraded', 'collection.saveItemInCollections', error, {
          collectionId: id,
        })
      )
    )
  );
  if (itemKey === 'imageId') await bustContestCollectionItemsCache([input.imageId]);
  const followIds = followCollectionIds.filter((id) => written.some((d) => d.collectionId === id));
  if (followIds.length > 0) {
    await Promise.all(
      followIds.map((collectionId) =>
        addContributorToCollection({
          targetUserId: userId,
          userId,
          collectionId,
          permissionFlags: permissionsMap.get(collectionId),
        })
      )
    );
  }

  if (itemKey === 'imageId' && input.imageId) {
    const imageId = input.imageId;
    for (const { collectionId } of written) {
      const collection = collections.find((c) => c.id === collectionId);
      await applyCollectionAutoTag(collection?.metadata as CollectionMetadataSchema | null, [
        imageId,
      ]);
    }
  }

  // Only a new entry is a submission: a re-save of one already there (same tag, or a tag change)
  // must not read as a second one.
  const reviewCollectionIds = uniq(
    written
      .filter((d) => d.status === CollectionItemStatus.REVIEW)
      .map((d) => d.collectionId)
      .filter((id) => !existingItemsByCollection.has(id))
  );
  await notifyCollectionSubmissionReceived({
    collections: collections.filter((c) => reviewCollectionIds.includes(c.id)),
    submitterId: userId,
  });

  // The feed index carries collection membership for hubs, and nothing about a
  // CollectionItem write reaches it on its own. Covers both directions: the
  // collections written to, and the ones the item was removed from, which are
  // only knowable from what was read before the write.
  if (input.imageId)
    await queueCollectionMembershipUpdate({
      collectionIds: [
        ...new Set([...collections.map((c) => c.id), ...existingItems.map((i) => i.collectionId)]),
      ],
      imageIds: [input.imageId],
    });

  // Check for updates to featured models
  if (input.modelId && collections.some((c) => c.id === FEATURED_MODEL_COLLECTION_ID)) {
    await (await modelService()).bustFeaturedModelsCache();
    const versions = await dbRead.modelVersion.findMany({
      where: { id: input.modelId },
      select: { id: true },
    });
    await bustOrchestratorModelCache(versions.map((x) => x.id));
  }

  // Clear cache for homeBlocks
  await Promise.all(
    upsertCollectionItems.map((item) =>
      homeBlockCacheBust(HomeBlockType.Collection, item.collectionId)
    )
  );

  // Update collection search index
  const affectedCollections = [
    ...upsertCollectionItems.map((item) => item.collectionId),
    ...removeFromCollectionIds,
  ];
  if (affectedCollections.length > 0) {
    await collectionsSearchIndex.queueUpdate(
      affectedCollections.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
    );
  }

  // Withheld between the check above and the write.
  if (withheldCollectionIds.length > 0) throw withheldWriteRefusedError([input.imageId as number]);
  if (feeCharge.error) throw feeCharge.error;
  if (feeCharge.unpaidCollectionIds.length > 0)
    throw throwInsufficientFundsError(
      'You do not have enough Buzz to pay the entry fee for every submitted image.'
    );
  return data.length > 0 ? 'added' : removedCount > 0 ? 'removed' : null;
};

// Charged after the write, so an entry the write left out is never charged. An entry this save's
// statement inserted is removed by its row id when the charge refuses or throws, unless a
// concurrent save has paid for it; a row another save inserted, or one already there, stays.
async function chargeSavedContestEntries({
  collectionIds,
  insertedItemIds,
  imageId,
  userId,
}: {
  collectionIds: number[];
  insertedItemIds: Map<number, number>;
  imageId: number;
  userId: number;
}) {
  const unpaidCollectionIds: number[] = [];
  let error: unknown;
  for (const collectionId of collectionIds) {
    let challengeId: number | null = null;
    try {
      const feeChallenge = await findFeeChallenge(collectionId);
      challengeId = feeChallenge?.id ?? null;
      const result = await chargeContestEntryFeesForCollection({
        collectionId,
        userId,
        imageIds: [imageId],
        feeChallenge,
      });
      if (result && result.unpaidImageIds.length > 0) unpaidCollectionIds.push(collectionId);
      else if (
        !insertedItemIds.has(collectionId) &&
        !(await contestEntryExists(collectionId, imageId))
      ) {
        // Found here by the write, then removed by a concurrent save's rollback before this one
        // recorded its payment. The fee is on the ledger, so a retry re-adds it without a charge.
        error ??= throwConflictError('Your entry was not saved. Please submit it again.');
        unpaidCollectionIds.push(collectionId);
      }
    } catch (e) {
      // Buzz may still commit the legs. The entry goes, and a retry re-inserts it and sends only
      // the legs the ledger lacks; a kept entry would never be charged again (the retry skips it).
      void logToAxiom({
        type: 'error',
        name: 'contest-entry-fee-unverified',
        message: e instanceof Error ? e.message : String(e),
        payload: {
          challengeId,
          collectionId,
          imageId,
          userId,
          collectionItemId: insertedItemIds.get(collectionId) ?? null,
          errorClass: e instanceof Error ? e.constructor.name : typeof e,
        },
      });
      error ??= e;
      unpaidCollectionIds.push(collectionId);
    }
  }
  const rollbackCollectionIds = unpaidCollectionIds.filter((id) => insertedItemIds.has(id));
  if (rollbackCollectionIds.length > 0) {
    await deleteUnpaidContestEntries(kyselyWrite, {
      ids: rollbackCollectionIds.map((id) => insertedItemIds.get(id) as number),
    }).catch((rollbackError) => {
      for (const collectionId of rollbackCollectionIds)
        void logToAxiom({
          type: 'error',
          name: 'contest-entry-fee-rollback-failed',
          message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          collectionId,
          userId,
          imageIds: [imageId],
          payload: { collectionItemId: insertedItemIds.get(collectionId) ?? null },
        });
    });
  }
  return { unpaidCollectionIds, error };
}

async function contestEntryExists(collectionId: number, imageId: number) {
  const row = await kyselyWrite
    .selectFrom('CollectionItem')
    .select('id')
    .where('collectionId', '=', collectionId)
    .where('imageId', '=', imageId)
    .executeTakeFirst();
  return row != null;
}

function withStoredModeratorMetadata(
  sent: CollectionMetadataSchema | undefined,
  stored: CollectionMetadataSchema | null | undefined
): CollectionMetadataSchema {
  const next = { ...sent };
  if (stored?.autoTagId === undefined) delete next.autoTagId;
  else next.autoTagId = stored.autoTagId;
  if (stored?.forcedBrowsingLevel === undefined) delete next.forcedBrowsingLevel;
  else next.forcedBrowsingLevel = stored.forcedBrowsingLevel;
  return next;
}

export const upsertCollection = async ({
  input,
  coverViewer,
}: {
  input: UpsertCollectionInput & {
    userId: number;
    isModerator?: boolean;
    isMember?: boolean;
    canUseMusic?: boolean;
    /** Only `createFolder` sets this; the client input can never make a folder. */
    asFolder?: boolean;
    /** A moderator on a session or a full-access key (`actsAsModerator`). */
    asModerator?: boolean;
    /** `credentialViews(ctx).asOwner`, for an initial image item's visibility check. */
    ownerView: boolean;
    csamReview?: boolean;
  };
  /** Who the editor's read showed the cover to, as for getCollectionById; the editor by default. */
  coverViewer?: { id?: number; isModerator?: boolean };
}) => {
  const {
    userId,
    isModerator,
    asModerator = false,
    isMember,
    canUseMusic,
    id,
    name,
    description,
    image,
    imageId,
    read,
    write,
    type,
    nsfw,
    mode: requestedMode,
    metadata,
    tags,
    asFolder,
    ownerView,
    csamReview = false,
    ...collectionItem
  } = input;
  const coverOwnerId = ownerViewerId(userId, ownerView);
  // Moderator-only on create and update. System writers that need a mode create the row directly.
  const mode = isModerator ? requestedMode : undefined;

  // `collectionItem.note` is NOT dead. `upsertCollectionInput` merges `collectionItemSchema`, so
  // `note` arrives from the client and reaches `items: { create: { ...collectionItem } }` below.
  // A grep for `note:` in a write position does not find it, because it is spread — this check was
  // deleted once on that evidence and had to be restored.
  await throwOnBlockedUserContent(
    [name, description, collectionItem.note, ...(await newTagNames(tags?.map((tag) => tag.name)))],
    { isModerator, surface: 'collection' }
  );

  // `autoTagId` writes tag rows onto every image submitted to the collection, including
  // images the submitter doesn't own (nothing in the save path validates image
  // ownership). In a collection anyone can create and manage, that would let a user
  // stamp an arbitrary tag onto a stranger's image — and a MODERATED tag additionally
  // drives `updateImageNsfwLevels`, so it could raise someone else's image out of view.
  // Moderator-only. Every other field here only affects the collection itself.
  // Non-moderators can't set or change it, but the edit modal round-trips the whole
  // metadata blob — so rejecting on PRESENCE would 403 a co-manager who opened Edit and
  // hit Save without touching (or knowing about) the field. Pin it to the stored value
  // instead: their save becomes a no-op on this field rather than a wall.
  // `forcedBrowsingLevel` is pinned the same way: it decides the collection's rating ahead of its
  // items and any moderator rating, so only moderators (or system writers) set it. Both are carried
  // over even when `metadata` is not sent, since the write replaces the whole blob.
  const pinnedMetadata = (stored: CollectionMetadataSchema | null | undefined) =>
    isModerator ? metadata ?? {} : withStoredModeratorMetadata(metadata, stored);

  if (id) {
    const permission = await getUserCollectionPermissionsById({
      id,
      userId,
      isModerator,
    });
    if (!permission.manage) {
      throw throwAuthorizationError('You do not have permission to manage this collection');
    }

    // Get current collection values for comparison
    const currentCollection = await dbWrite.collection.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        description: true,
        read: true,
        write: true,
        availability: true,
        mode: true,
        metadata: true,
        userId: true,
        type: true,
        image: { select: { id: true } },
      },
    });
    if (!currentCollection) throw throwNotFoundError(`No collection with id ${id}`);
    if (currentCollection.type === CollectionType.Music)
      assertCanUseMusicCollections(canUseMusic, isModerator);

    // An editor shown no cover because it is hidden from them sends `image: null`; that leaves the
    // stored cover as it is rather than removing it.
    const keepsHiddenCover =
      image === null &&
      !imageId &&
      !!currentCollection.image &&
      !(
        await getServableCoverCollectionIds(
          [
            {
              collectionId: currentCollection.id,
              collectionOwnerId: currentCollection.userId,
              imageId: currentCollection.image.id,
            },
          ],
          coverViewer ?? { id: userId, isModerator },
          dbWrite
        )
      ).has(currentCollection.id);

    const canConfigure = permission.isOwner || !!isModerator;
    // A folder stays a private-write folder, and nothing else becomes one by editing.
    const isFolder = currentCollection.mode === CollectionMode.Folder;
    if (!isFolder && mode === CollectionMode.Folder)
      throw throwBadRequestError('Folders are created from your profile');
    const nextRead = canConfigure ? read : undefined;
    const nextWrite = canConfigure && !isFolder ? write : undefined;
    const nextMode = canConfigure && !isFolder ? mode : undefined;

    const opensSubmissions =
      !!nextWrite &&
      nextWrite !== currentCollection.write &&
      nextWrite !== CollectionWriteConfiguration.Private;

    if (opensSubmissions && !isMember && !isModerator) {
      throw throwAuthorizationError(
        'A membership is required to open a collection to submissions.'
      );
    }

    // Mirrored by the cover checks in the create path below; edit both.
    const newCoverUrl = !imageId && image && image.id == null ? image.url : undefined;
    if (newCoverUrl)
      await assertClientKeysIssuedToCaller({
        urls: [newCoverUrl],
        userId,
        site: 'collection-cover',
      });
    // Before the transaction: the checks inside it pass `tx`, which the bytes check skips.
    if (!imageId && image?.url)
      startUploadBytesCheck({ keys: keysIn(image.url), site: 'collection-cover' });
    // A new cover that is a song needs the music flag; a cover kept as it was is not re-judged.
    const nextCoverId = imageId ?? image?.id;
    if (nextCoverId != null && nextCoverId !== currentCollection.image?.id)
      await assertCanSaveSongs([nextCoverId], canUseMusic, isModerator);

    const updated = await dbWrite.$transaction(async (tx) => {
      // Decided in the transaction: a cover row deleted after this read fails the `connect`
      // rather than turning it into an unchecked create.
      const coverId = imageId ?? image?.id;
      const existingCover =
        coverId != null
          ? await tx.image.findUnique({
              where: { id: coverId },
              select: { id: true, userId: true },
            })
          : null;
      if (
        existingCover &&
        existingCover.userId !== coverOwnerId &&
        existingCover.id !== currentCollection.image?.id &&
        !isModerator
      )
        throw imageUrlUnavailableError();
      if (existingCover && existingCover.id !== currentCollection.image?.id) {
        await assertCollectionCoverAllowed(existingCover.id, asModerator, tx);
      }
      if (!imageId && image && !existingCover) {
        await assertClientImageUrlsUsable({
          urls: [image.url],
          userId,
          db: tx,
          site: 'collection-cover',
        });
        if (image.url !== newCoverUrl)
          await assertClientKeysIssuedToCaller({
            urls: [image.url],
            userId,
            db: tx,
            site: 'collection-cover',
          });
      }

      if (tags) {
        // Attempt to run this first, collides with create/connect
        await tx.tagsOnCollection.deleteMany({
          where: {
            collectionId: id,

            tagId: {
              notIn: tags.filter(isTag).map((x) => x.id),
            },
          },
        });
      }

      const updated = await tx.collection.update({
        select: {
          id: true,
          mode: true,
          image: { select: { id: true, url: true, ingestion: true, type: true } },
          name: true,
          description: true,
          read: true,
          write: true,
          availability: true,
          userId: true,
        },
        where: { id },
        data: {
          name,
          description,
          nsfw,
          read: nextRead,
          write: nextWrite,
          mode: nextMode,
          metadata: pinnedMetadata(
            currentCollection.metadata as CollectionMetadataSchema | null
          ) as Prisma.JsonObject,
          image: imageId
            ? { connect: { id: imageId } }
            : image !== undefined && !keepsHiddenCover
            ? image === null
              ? { disconnect: true }
              : existingCover
              ? { connect: { id: existingCover.id } }
              : {
                  create: {
                    ...pickClientStillImageColumns(image),
                    meta:
                      (sanitizeProvenance(
                        image?.meta as Record<string, unknown> | null | undefined
                      ) as Prisma.JsonObject | undefined) ?? Prisma.JsonNull,
                    metadata: stripBlockProvenanceMetadata(image.metadata),
                    userId,
                    resources: undefined,
                    id: undefined,
                  },
                }
            : undefined,
          tags: tags
            ? {
                connectOrCreate: tags.filter(isTag).map((tag) => ({
                  where: { tagId_collectionId: { tagId: tag.id, collectionId: id as number } },
                  create: { tagId: tag.id },
                })),
                create: tags.filter(isNotTag).map((tag) => {
                  const name = tag.name.toLowerCase().trim();
                  return {
                    tag: {
                      connectOrCreate: {
                        where: { name },
                        create: { name, target: [TagTarget.Collection] },
                      },
                    },
                  };
                }),
              }
            : undefined,
        },
      });

      // No need to set randomId when changing to Contest mode - hash-based ordering is computed on-the-fly

      return updated;
    });

    // Count-cache refresh hits Redis — run it after the txn commits so it can't
    // add network latency to the interactive transaction's timeout budget.
    await userCollectionCountCache.refresh(updated.userId);
    if (isFolder) await userFolderCountCache.refresh(updated.userId);

    if (nextRead === CollectionReadConfiguration.Public && currentCollection.read !== nextRead) {
      // Only restores posts the collection itself hid: the `unpublishedByCollection` marker, or a
      // bare `prevPublishedAt` (what this hide wrote before the marker existed). Every other
      // unpublish stamps one of the excluded keys and is undone by its own republish path. A
      // collection-hidden post cannot be unpublished again (every unpublish skips posts that are
      // already down), so an action taken while it was hidden lands only on the owner, the images,
      // a hold, or the post's model or version; any of those keeps the post down.
      // One statement, so a failed lookup restores nothing.
      const restored = await dbWrite.$queryRaw<{ id: number }[]>`
        WITH reported AS (
          SELECT "userId"::bigint AS id FROM "CsamReport" WHERE "userId" IS NOT NULL
          UNION
          SELECT ("details"->>'secondaryUserId')::bigint FROM "CsamReport"
          WHERE "details"->>'secondaryUserId' ~ '^[0-9]{1,18}$'
        )
        UPDATE "Post" p SET
          "publishedAt" = (p."metadata"->>'prevPublishedAt')::timestamp,
          "metadata" = p."metadata" - 'prevPublishedAt' - 'unpublishedByCollection'
        WHERE p."collectionId" = ${updated.id}
          AND p."publishedAt" IS NULL
          AND p."metadata"->>'prevPublishedAt' IS NOT NULL
          AND (
            p."metadata"->>'unpublishedByCollection' = ${String(updated.id)}
            OR NOT p."metadata" ? 'unpublishedByCollection'
          )
          AND NOT p."metadata" ?| array['unpublishedAt', 'unpublishedBy', 'unpublishedReason', 'repairStampAt',
            'takedown', 'takedownClearedAt']
          AND NOT EXISTS (
            SELECT 1 FROM "User" u WHERE u.id = p."userId" AND u."bannedAt" IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM "Image" i
            WHERE i."postId" = p.id AND (i.ingestion = 'Blocked' OR i."needsReview" = 'csam')
          )
          AND NOT EXISTS (
            SELECT 1 FROM "TextScanHold" h
            WHERE h."entityType" = 'Post' AND h."entityId" = p.id AND h.status = 'Confirmed'
          )
          AND NOT EXISTS (SELECT 1 FROM reported r WHERE r.id = p."userId")
          AND (
            p."modelVersionId" IS NULL
            OR EXISTS (
              SELECT 1 FROM "ModelVersion" mv
              JOIN "Model" m ON m.id = mv."modelId"
              WHERE mv.id = p."modelVersionId" AND mv.status = 'Published' AND m.status = 'Published'
            )
          )
        RETURNING p.id
      `;
      syncReviewsOfMovedPosts({
        change: 'publish',
        postIds: restored.map((post) => post.id),
        onReviews: (reviews) => refreshHasReceivedReviews(reviews),
      });
      // Restore bypasses afterPostsPublish.
      await scanSongTitlesOfPosts(restored.map((post) => post.id)).catch(handleLogError);
    } else if (!updated.mode && updated.read !== CollectionReadConfiguration.Public) {
      // otherwise set publishedAt to null when no mode is setup. Already-unpublished posts are
      // left alone so their own stamps survive.
      const hidden = await dbWrite.$queryRaw<{ id: number }[]>`
        UPDATE "Post" SET
          "publishedAt" = NULL,
          "metadata" = COALESCE("metadata", '{}'::jsonb) || jsonb_build_object(
            'prevPublishedAt', "publishedAt",
            'unpublishedByCollection', ${updated.id}::int
          )
        WHERE "collectionId" = ${updated.id} AND "publishedAt" IS NOT NULL
        RETURNING id
      `;
      syncReviewsOfMovedPosts({
        change: 'unpublish',
        postIds: hidden.map((post) => post.id),
        onReviews: (reviews) => refreshHasReceivedReviews(reviews),
      });
    }

    // Follow rows carry whatever the collection granted for free when they were written, so
    // they have to be re-derived whenever that grant changes — otherwise closing a collection
    // leaves every follower holding ADD, which both keeps them writing to it and makes them
    // read as elevated collaborators to the roster. Compare against `currentCollection`, NOT
    // the post-update row: `updated.write` already holds the new value, so the condition was
    // false exactly when it needed to fire.
    if (
      (nextWrite && nextWrite !== currentCollection.write) ||
      (nextRead && nextRead !== currentCollection.read)
    ) {
      const previousFreeGrant = freeGrantPermissions(currentCollection);
      const permissions = freeGrantPermissions(updated);

      // An invited collaborator's grant is theirs, not the collection's — resetting it here
      // would revoke every collaborator the moment the owner touches privacy. Matches the
      // seat definition the caps and the roster use, so a re-invited collaborator (invite
      // flipped back to Pending) stays protected.
      const collaborators = await dbWrite.collectionInvite.findMany({
        where: liveInviteWhere(updated.id),
        select: { userId: true },
      });

      // Only rows that are EXACTLY the grant the collection used to hand out for free — i.e.
      // rows `addContributorToCollection` wrote from `followPermissions`. Rows carrying
      // anything else were granted by something other than following (an accepted invite, the
      // contest-manager join URL, historical staff rows), and this resync has never run in
      // production, so "not explicitly excluded" would silently revoke all of them.
      await dbWrite.collectionContributor.updateMany({
        where: {
          collectionId: updated.id,
          userId: { notIn: [updated.userId, ...collaborators.map((c) => c.userId)] },
          permissions: { equals: previousFreeGrant },
        },
        data: {
          permissions,
        },
      });
    }

    // Start image ingestion only if it's ingestion status is pending
    if (updated.image && updated.image.ingestion === ImageIngestionStatus.Pending) {
      enqueueImageIngestion({
        images: [updated.image],
        name: 'collection-image-ingest',
        userId,
      });
    }

    await collectionsSearchIndex.queueUpdate([{ id, action: SearchIndexUpdateQueueAction.Update }]);

    // Recomputes skip hidden collections, so anything that changed while it was hidden (a verdict
    // landing, a moderator rating, an item) only reaches nsfwLevel here; the scan may skip as
    // unchanged. Queued rather than inline: the recompute can time out on a huge collection.
    if (collectionBecameVisible(currentCollection, updated))
      await enqueueJobs([
        {
          entityType: EntityType.Collection,
          entityId: updated.id,
          type: JobQueueType.UpdateNsfwLevel,
        },
      ]).catch((error) =>
        logToAxiom({
          type: 'error',
          name: 'collection-nsfw-recompute-enqueue-failed',
          message: error instanceof Error ? error.message : String(error),
          collectionId: updated.id,
        })
      );

    if (shouldScanCollection(currentCollection, updated))
      scanEntityInBackground({ entityType: 'Collection', entityId: updated.id });

    // nb: doing this will delete a user's own image
    // if (currentCollection.image && !input.image) {
    //   const isOwner = await isImageOwner({
    //     userId,
    //     isModerator,
    //     imageId: currentCollection.image.id,
    //   });
    //   if (isOwner) {
    //     await deleteImageById({ id: currentCollection.image.id });
    //   }
    // }

    await preventReplicationLag('collection', updated.id);

    return updated;
  }

  if (mode === CollectionMode.Folder && !asFolder)
    throw throwBadRequestError('Folders are created from your profile');
  const createWrite = asFolder ? CollectionWriteConfiguration.Private : write;

  if (
    createWrite &&
    createWrite !== CollectionWriteConfiguration.Private &&
    !isMember &&
    !isModerator
  ) {
    throw throwAuthorizationError('A membership is required to open a collection to submissions.');
  }

  // The initial item below is written directly, skipping saveItemInCollections' contest refusal.
  if (type === CollectionType.Model3D && mode === CollectionMode.Contest) {
    throw throwBadRequestError('3D model collections cannot be contests');
  }
  if (type === CollectionType.Music) assertCanUseMusicCollections(canUseMusic, isModerator);
  if (type === CollectionType.Music && mode === CollectionMode.Contest) {
    throw throwBadRequestError('Playlists cannot be contests');
  }
  // A playlist starts with a song, and an image collection with no song.
  if (imageId && type && (type === CollectionType.Music || type === CollectionType.Image)) {
    if ((await imageCollectionType(imageId)) !== type)
      throw throwBadRequestError('Collection type mismatch');
  }
  if (imageId) await assertCanSaveSongs([imageId], canUseMusic, isModerator);

  for (const [itemKey, itemId] of [
    ['imageId', imageId],
    ['postId', collectionItem.postId],
    ['articleId', collectionItem.articleId],
    ['modelId', collectionItem.modelId],
    ['model3dId', collectionItem.model3dId],
  ] as const) {
    if (itemId)
      await assertCollectionItemsVisibleToViewer({
        itemKey,
        ids: [itemId],
        userId,
        isModerator,
        ownerView,
      });
  }

  const hasInitialItem = [
    collectionItem.modelId,
    collectionItem.articleId,
    collectionItem.postId,
    collectionItem.model3dId,
    imageId,
  ].some((id) => id != null);

  // On create `imageId` is the first item, so the cover only ever comes as `image`.
  const newCoverUrl = image && image.id == null ? image.url : undefined;
  if (newCoverUrl)
    await assertClientKeysIssuedToCaller({ urls: [newCoverUrl], userId, site: 'collection-cover' });
  let existingCover: { id: number; userId: number } | null = null;
  if (image?.id != null) {
    // primary: a block or ownership change from moments ago must refuse the cover.
    existingCover = await dbWrite.image.findUnique({
      where: { id: image.id },
      select: { id: true, userId: true },
    });
  }
  if (existingCover && existingCover.userId !== coverOwnerId && !isModerator)
    throw imageUrlUnavailableError();
  if (existingCover) await assertCollectionCoverAllowed(existingCover.id, asModerator);
  if (image && !existingCover) {
    await assertClientImageUrlsUsable({ urls: [image.url], userId, site: 'collection-cover' });
    if (image.url !== newCoverUrl)
      await assertClientKeysIssuedToCaller({ urls: [image.url], userId, site: 'collection-cover' });
  }

  const collection = await dbWrite.$transaction(async (tx) => {
    const created = await tx.collection.create({
      select: {
        id: true,
        image: { select: { id: true, url: true, ingestion: true, type: true } },
        name: true,
        description: true,
        read: true,
        write: true,
        availability: true,
        userId: true,
        mode: true,
      },
      data: {
        name,
        description,
        nsfw,
        read,
        write: createWrite,
        // The relation form, not `userId`: Prisma takes the nested `image` write only on a checked create.
        user: { connect: { id: userId } },
        ...(asFolder
          ? {
              type: null,
              mode: CollectionMode.Folder,
              // Keeps folders out of every collection search index without a clause in each.
              availability: Availability.Unsearchable,
            }
          : { type, mode }),
        metadata: pinnedMetadata(undefined) as Prisma.JsonObject,
        image: !image
          ? undefined
          : existingCover
          ? { connect: { id: existingCover.id } }
          : {
              create: {
                ...pickClientStillImageColumns(image),
                meta:
                  (sanitizeProvenance(image.meta as Record<string, unknown> | null | undefined) as
                    | Prisma.JsonObject
                    | undefined) ?? Prisma.JsonNull,
                metadata: stripBlockProvenanceMetadata(image.metadata),
                userId,
                resources: undefined,
                id: undefined,
              },
            },
        contributors: {
          create: {
            userId,
            permissions: [
              CollectionContributorPermission.MANAGE,
              CollectionContributorPermission.ADD,
              CollectionContributorPermission.VIEW,
            ],
          },
        },
        // Only with an entity: an item-less row would count toward itemCount and the per-user cap.
        ...(hasInitialItem && {
          items: { create: { ...collectionItem, imageId, addedById: userId } },
        }),
        tags: tags
          ? {
              create: tags.map((tag) => {
                const name = tag.name.toLowerCase().trim();
                return {
                  tag: {
                    connectOrCreate: {
                      where: { name },
                      create: { name, target: [TagTarget.Collection] },
                    },
                  },
                };
              }),
            }
          : undefined,
      },
    });
    // The first item is ACCEPTED; read after the insert, so a withhold committed before this read rolls it back.
    if (isModerator && imageId) await assertMayLoosenImages([imageId], { csamReview });
    return created;
  });

  await userCollectionCountCache.refresh(userId);
  if (asFolder) await userFolderCountCache.refresh(userId);
  await bustContestCollectionItemsCache([imageId]);

  if (collection.image && collection.image.ingestion === ImageIngestionStatus.Pending) {
    enqueueImageIngestion({
      images: [collection.image],
      name: 'collection-image-ingest',
      userId,
    });
  }

  if (shouldScanCollection(null, collection))
    scanEntityInBackground({ entityType: 'Collection', entityId: collection.id });

  // Route subsequent reads to primary while the replica catches up so the
  // post-create redirect to /collections/[id] doesn't 404 on a fresh row.
  await Promise.all([
    preventReplicationLag('collection', collection.id),
    preventReplicationLag('userCollections', userId),
  ]);

  return collection;
};

/**
 * Refuses an image as a collection cover: a deal file's or review's copy (`assertNotDealFileImages`),
 * for everyone; and, outside a moderator view (`actsAsModerator`), one whose block refuses its owner
 * the media (`ownerMediaAllowed`), since the cover serves it. The visibility checks keep an owner's
 * blocked row, so without this an owner could set their own blocked image as a cover and have it
 * served.
 */
async function assertCollectionCoverAllowed(
  imageId: number,
  asModerator: boolean,
  db: Pick<Prisma.TransactionClient, 'image'> = dbWrite
) {
  await assertNotDealFileImages([imageId], 'used here');
  if (asModerator) return;
  // primary: a block from moments ago must refuse it.
  const image = await db.image.findUnique({
    where: { id: imageId },
    select: { ingestion: true, blockedFor: true },
  });
  if (image && !ownerMediaAllowed(image))
    throw throwBadRequestError('This image is blocked and cannot be used here.');
}

export const updateCollectionCoverImage = async ({
  input,
}: {
  input: UpdateCollectionCoverImageInput & {
    userId: number;
    isModerator?: boolean;
    canUseMusic?: boolean;
    /** A moderator on a session or a full-access key (`actsAsModerator`). */
    asModerator?: boolean;
    /** `credentialViews(ctx).asOwner`: without it the manager is no owner of the image. */
    ownerView: boolean;
  };
}) => {
  const { id, imageId, userId, isModerator, canUseMusic, asModerator = false, ownerView } = input;
  const permission = await getUserCollectionPermissionsById({
    id,
    userId,
    isModerator,
  });

  if (!permission.manage) {
    throw throwAuthorizationError('You do not have permission to manage this collection');
  }
  if (!canUseMusic && !isModerator) {
    const collection = await dbRead.collection.findUnique({
      where: { id },
      select: { type: true },
    });
    if (collection?.type === CollectionType.Music)
      assertCanUseMusicCollections(canUseMusic, isModerator);
    await assertCanSaveSongs([imageId], canUseMusic, isModerator);
  }

  await assertImageVisibleToViewer({
    id: imageId,
    userId: ownerViewerId(userId, ownerView),
    isModerator: asModerator,
    music: !!canUseMusic || asModerator,
    confirmBlockOnPrimary: true,
  });
  await assertCollectionCoverAllowed(imageId, asModerator);

  const updated = await dbWrite.collection.update({
    select: { id: true, image: { select: { id: true, url: true, ingestion: true, type: true } } },
    where: { id },
    data: {
      image: { connect: { id: imageId } },
    },
  });

  if (!updated) throw throwNotFoundError(`No collection with id ${id}`);

  return updated;
};

interface ModelCollectionItem {
  type: 'model';
  data: GetModelsWithImagesAndModelVersions;
}

interface PostCollectionItem {
  type: 'post';
  data: PostsInfiniteModel;
}

interface ImageCollectionItem {
  type: 'image';
  data: ImagesInfiniteModel;
}

interface ArticleCollectionItem {
  type: 'article';
  data: ArticleGetAll[0];
}

export type CollectionItemExpanded = {
  id: number;
  status?: CollectionItemStatus;
  createdAt: Date | null;
  scores?: { userId: number; score: number }[] | null;
  rejectionReason?: CollectionItemRejectionReason | null;
  rejectionDetail?: string | null;
} & (ModelCollectionItem | PostCollectionItem | ImageCollectionItem | ArticleCollectionItem);

// Helper to parse cursor for collection items
// Format: "seed:sortKey:id" for contest random sort, or just "id" for other sorts
function parseCollectionCursor(cursor: string | undefined): {
  seed?: number;
  sortKey?: number;
  id?: number;
} {
  if (!cursor) return {};
  const parts = cursor.split(':');
  if (parts.length === 3) {
    return {
      seed: Number(parts[0]),
      sortKey: Number(parts[1]),
      id: Number(parts[2]),
    };
  }
  // Fallback: just an id
  return { id: Number(parts[0]) };
}

// Helper to create cursor for collection items
function createCollectionCursor(seed: number, sortKey: number, id: number): string {
  return `${seed}:${sortKey}:${id}`;
}

function collectionItemSortKey(type: CollectionType | null, sort: CollectionItemSort) {
  const direction: 'ASC' | 'DESC' = sort === CollectionItemSort.Oldest ? 'ASC' : 'DESC';
  const byItem = { join: Prisma.empty, key: 'ci.id', tie: 'ci.id', direction };
  if (sort === CollectionItemSort.RecentlyAdded) return byItem;
  // Keys and null placement follow each type's feed (getModelsRaw, getPostSortClauses,
  // getArticles, getAllImages); COALESCE puts the nulls where that feed's ORDER BY does, so a
  // row comparison can page through them.
  switch (type) {
    case CollectionType.Model:
      return {
        join: Prisma.sql`LEFT JOIN "ModelMetric" mm ON mm."modelId" = ci."modelId"`,
        key: `COALESCE(mm."lastVersionAt", '${
          direction === 'DESC' ? '-infinity' : 'infinity'
        }'::timestamp)`,
        tie: 'ci."modelId"',
        direction,
      };
    case CollectionType.Post:
      return {
        join: Prisma.sql`LEFT JOIN "Post" p ON p.id = ci."postId"`,
        key: `COALESCE(p."publishedAt", 'infinity'::timestamp)`,
        tie: 'ci."postId"',
        direction,
      };
    case CollectionType.Article:
      return {
        join: Prisma.sql`LEFT JOIN "Article" a ON a.id = ci."articleId"`,
        key: `COALESCE(a."publishedAt", 'infinity'::timestamp)`,
        tie: 'ci."articleId"',
        direction,
      };
    case CollectionType.Image:
    case CollectionType.Music:
      return { join: Prisma.empty, key: 'ci."imageId"', tie: 'ci.id', direction };
    default:
      return byItem;
  }
}

/**
 * ORDER BY and keyset cursor for a collection item read in the collection page's own sort.
 * The cursor item's position is read only within `cursorScope`, so an id outside it pages to
 * nothing.
 */
export function collectionItemSortSql({
  type,
  sort,
  cursorId,
  cursorScope,
}: {
  type: CollectionType | null;
  sort: CollectionItemSort;
  cursorId?: number;
  cursorScope: Prisma.Sql;
}) {
  const { join, key, tie, direction } = collectionItemSortKey(type, sort);
  const dir = Prisma.raw(direction);
  const position = Prisma.raw(`${key}, ${tie}`);
  const cursorCondition = cursorId
    ? Prisma.sql`AND (${position}) ${Prisma.raw(direction === 'DESC' ? '<' : '>')} (
        SELECT ${position} FROM "CollectionItem" ci ${join} WHERE ci.id = ${cursorId} ${cursorScope}
      )`
    : Prisma.empty;
  return {
    join,
    orderBy: Prisma.sql`${Prisma.raw(key)} ${dir}, ${Prisma.raw(tie)} ${dir}`,
    cursorCondition,
  };
}

export type CollectionItemsResult = {
  items: CollectionItemExpanded[];
  nextCursor?: string;
};

// The AI review job stamps this as the reviewer on items it hands to a human.
export const AI_REVIEW_SYSTEM_USER_ID = -1;

export const getCollectionItemsByCollectionId = async ({
  input,
  user,
  imagesAsPublicCatalog = false,
  coverage,
  requireRead = false,
  asModerator,
  asOwner = false,
}: {
  input: UserPreferencesInput & GetAllCollectionItemsSchema;
  // Requires user here because models service uses it
  user?: SessionUser;
  /**
   * Read image items the way the public image catalog (`runImageSearch`) does: with no
   * viewer, so no owner or moderator carve-outs, and with the poi/minor exclusion. The
   * collection permission check above still uses `user`.
   */
  imagesAsPublicCatalog?: boolean;
  /** See `getModelsRaw`. */
  coverage?: CoverageAudience;
  /**
   * Answer a collection the viewer may neither read nor submit to as a missing one. Callers that
   * leave it off must check read themselves.
   */
  requireRead?: boolean;
  /** Whether the request reads with a moderator's view; default false (`credentialViews`). */
  asModerator?: boolean;
  /** Whether the request may see the user's own unpublished and private items; default false. */
  asOwner?: boolean;
}): Promise<CollectionItemsResult> => {
  const {
    statuses = [CollectionItemStatus.ACCEPTED],
    limit = 50,
    collectionId,
    cursor,
    forReview,
    awaitingHumanReview,
    reviewSort,
    sort,
    collectionTagId,
  } = input;

  const userPreferencesInput = userPreferencesSchema.parse(input);

  const isModerator = asModerator === true && !!user?.isModerator;
  // Ownership and contributor rights follow the user even on a scoped key: it is their own
  // collection. The item reads inside still get no owner or moderator view.
  const itemsViewer = !asOwner
    ? undefined
    : user && isModerator !== !!user.isModerator
    ? { ...user, isModerator }
    : user;
  const permission = await getUserCollectionPermissionsById({
    id: input.collectionId,
    userId: user?.id,
    isModerator,
  });

  // Readers and managers see every item. A viewer who may only submit (the usual contest setup:
  // anyone may add, entries hidden) sees only their own. Anyone else gets a missing collection.
  const readsAll = canReadCollectionItems(permission);
  const submitsOnly = !readsAll && (permission.write || permission.writeReview) && !!user?.id;
  if (requireRead && !readsAll && !submitsOnly) throw throwNotFoundError('Collection not found');
  const ownItemsCondition =
    requireRead && !readsAll ? Prisma.sql`AND ci."addedById" = ${user?.id}` : Prisma.sql``;

  if (
    (forReview ||
      statuses.includes(CollectionItemStatus.REVIEW) ||
      statuses.includes(CollectionItemStatus.REJECTED)) &&
    !permission.isOwner &&
    !permission.manage
  ) {
    throw throwAuthorizationError('You do not have permission to view review items');
  }

  // Review flows read from the primary to avoid replica lag after accept/deny
  // mutations. Non-review callers stick with the read replica. The permission
  // check above ensures only owners/managers/moderators reach the primary.
  const itemDb = forReview ? dbWrite : dbRead;

  const collectionFindArgs = { where: { id: collectionId } } as const;
  const collection = await itemDb.collection.findUniqueOrThrow(collectionFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'collection', caller: 'getAllCollectionItems' });
    return dbWrite.collection.findUniqueOrThrow(collectionFindArgs);
  });

  const useRandomSort = !forReview && !sort && collection.mode === CollectionMode.Contest;

  // The system user stamps every item it touches, accept and reject included, so the stamp alone
  // means "the AI saw this". Only a stamped item still sitting in REVIEW is waiting on a person.
  const awaitingHumanCondition = awaitingHumanReview
    ? Prisma.sql`AND ci."reviewedById" = ${AI_REVIEW_SYSTEM_USER_ID} AND ci.status = 'REVIEW'::"CollectionItemStatus"`
    : Prisma.sql``;

  // For contest mode, use hash-based random ordering with cursor support
  let collectionItems: {
    id: number;
    modelId: number | null;
    postId: number | null;
    imageId: number | null;
    articleId: number | null;
    status?: CollectionItemStatus;
    createdAt: Date | null;
    scores?: { userId: number; score: number }[];
    sortKey?: number;
    rejectionReason?: CollectionItemRejectionReason | null;
    rejectionDetail?: string | null;
  }[];
  let currentSeed: number | undefined;

  if (useRandomSort) {
    // Parse cursor to get seed and position
    const parsedCursor = parseCollectionCursor(cursor);

    // Use seed from cursor for pagination continuity, or get current seed
    currentSeed = parsedCursor.seed ?? (await getCollectionRandomSeed());

    // Build the raw SQL query with hash-based ordering
    const statusArray = statuses.map((s) => `'${s}'`).join(', ');
    const tagCondition = collectionTagId
      ? Prisma.sql`AND ci."tagId" = ${collectionTagId}`
      : Prisma.sql``;
    const imageIngestionCondition =
      collection.type === CollectionType.Image || collection.type === CollectionType.Music
        ? Prisma.sql`AND (i."ingestion" = 'Scanned' OR i.id IS NULL)`
        : Prisma.sql``;

    // Cursor condition for pagination
    const cursorCondition =
      parsedCursor.sortKey !== undefined && parsedCursor.id !== undefined
        ? Prisma.sql`AND (
            abs(mod(hashtext(concat(ci.id::text, ${currentSeed.toString()})), 1000000000)) < ${
            parsedCursor.sortKey
          }
            OR (
              abs(mod(hashtext(concat(ci.id::text, ${currentSeed.toString()})), 1000000000)) = ${
            parsedCursor.sortKey
          }
              AND ci.id < ${parsedCursor.id}
            )
          )`
        : Prisma.sql``;

    const rawItems = await itemDb.$queryRaw<
      {
        id: number;
        modelId: number | null;
        postId: number | null;
        imageId: number | null;
        articleId: number | null;
        status: CollectionItemStatus;
        createdAt: Date | null;
        sortKey: number;
      }[]
    >`
      SELECT
        ci.id,
        ci."modelId",
        ci."postId",
        ci."imageId",
        ci."articleId",
        ci."status",
        ci."createdAt",
        abs(mod(hashtext(concat(ci.id::text, ${currentSeed.toString()})), 1000000000)) as "sortKey"
      FROM "CollectionItem" ci
      LEFT JOIN "Image" i ON ci."imageId" = i.id
      WHERE ci."collectionId" = ${collectionId}
        AND ci."status" IN (${Prisma.raw(statusArray)})
        ${tagCondition}
        ${awaitingHumanCondition}
        ${imageIngestionCondition}
        ${ownItemsCondition}
        ${cursorCondition}
      ORDER BY "sortKey" DESC, ci.id DESC
      LIMIT ${limit + 1}
    `;

    collectionItems = rawItems;
  } else {
    // Determine sort direction
    let sortDirection: 'ASC' | 'DESC' = 'DESC';
    if (forReview && reviewSort === CollectionReviewSort.Oldest) {
      sortDirection = 'ASC';
    }

    // Parse simple cursor for non-random sort
    const parsedCursor = parseCollectionCursor(cursor);

    // Build SQL conditions
    const statusArray = statuses.map((s) => `'${s}'`).join(', ');
    const tagCondition = collectionTagId
      ? Prisma.sql`AND ci."tagId" = ${collectionTagId}`
      : Prisma.sql``;
    const imageIngestionCondition =
      (collection.type === CollectionType.Image || collection.type === CollectionType.Music) &&
      !forReview
        ? Prisma.sql`AND i."ingestion" = 'Scanned'`
        : Prisma.sql``;
    // Hydration would drop these rows anyway; filtering here keeps a page of dead rows from
    // rendering as an empty queue, and keeps the queue reading the same predicate as the counts.
    // The level is the request's, already held to the domain cap; masked so a client-sent Blocked
    // bit cannot let Blocked targets through.
    const reviewLevels = (input.browsingLevel ?? allBrowsingLevelsFlag) & allBrowsingLevelsFlag;
    const reviewVisibleCondition = forReview
      ? Prisma.sql`AND ${reviewQueueVisibleTargetSql(
          reviewLevels,
          await resolveReviewQueueExclusions({
            levels: reviewLevels,
            viewerId: asOwner ? user?.id : undefined,
            isModerator,
          })
        )}`
      : Prisma.sql``;

    const itemSort = sort
      ? collectionItemSortSql({
          type: collection.type,
          sort,
          cursorId: parsedCursor.id,
          cursorScope: Prisma.sql`AND ci."collectionId" = ${collectionId} ${ownItemsCondition}`,
        })
      : undefined;

    // Cursor condition for compound ordering (createdAt, id)
    // The cursor item is looked up only among the items this viewer may list.
    const cursorItemScope = Prisma.sql`AND "collectionId" = ${collectionId} ${
      requireRead && !readsAll ? Prisma.sql`AND "addedById" = ${user?.id}` : Prisma.sql``
    }`;
    const cursorCondition = itemSort
      ? itemSort.cursorCondition
      : parsedCursor.id
      ? sortDirection === 'DESC'
        ? Prisma.sql`AND (
            ci."createdAt" < (SELECT "createdAt" FROM "CollectionItem" WHERE id = ${parsedCursor.id} ${cursorItemScope})
            OR (
              ci."createdAt" = (SELECT "createdAt" FROM "CollectionItem" WHERE id = ${parsedCursor.id} ${cursorItemScope})
              AND ci.id < ${parsedCursor.id}
            )
            OR ci."createdAt" IS NULL
          )`
        : Prisma.sql`AND (
            ci."createdAt" > (SELECT "createdAt" FROM "CollectionItem" WHERE id = ${parsedCursor.id} ${cursorItemScope})
            OR (
              ci."createdAt" = (SELECT "createdAt" FROM "CollectionItem" WHERE id = ${parsedCursor.id} ${cursorItemScope})
              AND ci.id < ${parsedCursor.id}
            )
            OR (SELECT "createdAt" FROM "CollectionItem" WHERE id = ${parsedCursor.id} ${cursorItemScope}) IS NULL
          )`
      : Prisma.sql``;

    // Execute raw SQL query
    const rawItems = await itemDb.$queryRaw<
      {
        id: number;
        modelId: number | null;
        postId: number | null;
        imageId: number | null;
        articleId: number | null;
        status: CollectionItemStatus | null;
        createdAt: Date | null;
        rejectionReason: CollectionItemRejectionReason | null;
        rejectionDetail: string | null;
      }[]
    >`
      SELECT
        ci.id,
        ci."modelId",
        ci."postId",
        ci."imageId",
        ci."articleId",
        ${
          forReview || statuses.some((status) => status !== CollectionItemStatus.ACCEPTED)
            ? Prisma.sql`ci."status"::text as status,`
            : Prisma.sql``
        }
        ${
          forReview
            ? Prisma.sql`ci."rejectionReason"::text as "rejectionReason", ci."rejectionDetail",`
            : Prisma.sql``
        }
        ci."createdAt"
      FROM "CollectionItem" ci
      ${
        collection.type === CollectionType.Image || collection.type === CollectionType.Music
          ? Prisma.sql`LEFT JOIN "Image" i ON ci."imageId" = i.id`
          : Prisma.sql``
      }
      ${itemSort?.join ?? Prisma.sql``}
      WHERE ci."collectionId" = ${collectionId}
        AND ci."status" IN (${Prisma.raw(statusArray)})
        ${tagCondition}
        ${awaitingHumanCondition}
        ${imageIngestionCondition}
        ${reviewVisibleCondition}
        ${ownItemsCondition}
        ${cursorCondition}
      ORDER BY ${
        itemSort?.orderBy ?? Prisma.sql`ci."createdAt" ${Prisma.raw(sortDirection)}, ci.id DESC`
      }
      LIMIT ${limit + 1}
    `;

    // Handle scores separately if needed (forReview)
    if (forReview && user?.id) {
      const itemIds = rawItems.map((item) => item.id);
      const scores = await itemDb.collectionItemScore.findMany({
        where: {
          collectionItemId: { in: itemIds },
          userId: user.id,
        },
        select: {
          collectionItemId: true,
          userId: true,
          score: true,
        },
      });

      // Map scores to items
      collectionItems = rawItems.map((item) => ({
        ...item,
        status: item.status as CollectionItemStatus | undefined,
        scores: scores
          .filter((s) => s.collectionItemId === item.id)
          .map((s) => ({ userId: s.userId, score: s.score })),
      }));
    } else {
      collectionItems = rawItems.map((item) => ({
        ...item,
        status: item.status as CollectionItemStatus | undefined,
      }));
    }
  }

  // Determine next cursor
  let nextCursor: string | undefined;
  if (collectionItems.length > limit) {
    const lastItem = collectionItems[limit - 1]; // Get the actual last item (not the extra one)
    collectionItems = collectionItems.slice(0, limit); // Remove the extra item

    if (useRandomSort && currentSeed !== undefined && lastItem.sortKey !== undefined) {
      nextCursor = createCollectionCursor(currentSeed, lastItem.sortKey, lastItem.id);
    } else {
      nextCursor = lastItem.id.toString();
    }
  }

  if (collectionItems.length === 0) {
    return { items: [], nextCursor: undefined };
  }

  const modelIds = collectionItems.map((item) => item.modelId).filter(isDefined);

  const models =
    modelIds.length > 0
      ? await (
          await modelService()
        ).getModelsWithImagesAndModelVersions({
          user: itemsViewer,
          coverage,
          input: {
            limit: modelIds.length,
            sort: ModelSort.Newest,
            period: MetricTimeframe.AllTime,
            periodMode: 'stats',
            hidden: false,
            favorites: false,
            ...userPreferencesInput,
            ids: modelIds,
            browsingLevel: input.browsingLevel,
          },
        })
      : { items: [] };

  const articleIds = collectionItems.map((item) => item.articleId).filter(isDefined);

  const articles =
    articleIds.length > 0
      ? await (
          await articleService()
        ).getArticles({
          limit: articleIds.length,
          period: MetricTimeframe.AllTime,
          periodMode: 'stats',
          sort: ArticleSort.Newest,
          ...userPreferencesInput,
          browsingLevel: input.browsingLevel,
          sessionUser: itemsViewer,
          asModerator: !!itemsViewer?.isModerator,
          ids: articleIds,
          include: ['cosmetics'],
        })
      : { items: [] };

  // A review read shows REVIEW and REJECTED submissions before they are rated. ACCEPTED ones are
  // read as the collection shows them to anyone.
  const isReviewed = (item: (typeof collectionItems)[number]) =>
    !!forReview && item.status !== CollectionItemStatus.ACCEPTED;
  const readImages = async (ids: number[], review: boolean) =>
    ids.length > 0
      ? (
          await getAllImages({
            include: ['cosmetics', 'tagIds', 'profilePictures'],
            limit: ids.length,
            period: MetricTimeframe.AllTime,
            periodMode: 'stats',
            sort: ImageSort.Newest,
            ...userPreferencesInput,
            browsingLevel: input.browsingLevel,
            user: imagesAsPublicCatalog ? undefined : user,
            ...(imagesAsPublicCatalog
              ? { disablePoi: true, disableMinor: true }
              : { asModerator: isModerator, asOwner }),
            ids,
            headers: { src: 'getCollectionItemsByCollectionId' },
            includeBaseModel: true,
            pending: review,
            reviewCollectionId: review ? collectionId : undefined,
            withMeta: false,
            dbTarget: forReview ? 'write' : 'read',
          })
        ).items
      : [];
  const imageIdsWhere = (review: boolean) =>
    collectionItems
      .filter((item) => isReviewed(item) === review)
      .map((item) => item.imageId)
      .filter(isDefined);
  const images = {
    items: (
      await Promise.all([
        readImages(imageIdsWhere(true), true),
        readImages(imageIdsWhere(false), false),
      ])
    ).flat(),
  };

  const postIds = collectionItems.map((item) => item.postId).filter(isDefined);

  const posts =
    postIds.length > 0
      ? await getPostsInfinite({
          limit: postIds.length,
          period: MetricTimeframe.AllTime,
          periodMode: 'published',
          sort: PostSort.Newest,
          ...userPreferencesInput,
          user,
          asModerator: isModerator,
          asOwner,
          browsingLevel: input.browsingLevel,
          ids: postIds,
          include: ['cosmetics'],
        })
      : { items: [] };

  const collectionItemsExpanded: CollectionItemExpanded[] = collectionItems
    .map(({ imageId, postId, articleId, modelId, ...collectionItemRemainder }) => {
      if (modelId) {
        // Get all model info:
        const model = models.items.find((m) => m.id === modelId);
        if (!model) {
          return null;
        }

        return {
          ...collectionItemRemainder,
          type: 'model' as const,
          data: model,
        };
      }

      if (postId) {
        const post = posts.items.find((p) => p.id === postId);

        if (!post) {
          return null;
        }

        return {
          ...collectionItemRemainder,
          type: 'post' as const,
          data: post,
        };
      }

      if (imageId) {
        const image = images.items.find((i) => i.id === imageId);

        if (!image) {
          return null;
        }

        return {
          ...collectionItemRemainder,
          type: 'image' as const,
          data: image,
        };
      }

      if (articleId) {
        const article = articles.items.find((a) => a.id === articleId);

        if (!article) {
          return null;
        }

        return {
          ...collectionItemRemainder,
          type: 'article' as const,
          data: article,
        };
      }

      return null;
    })
    .filter(isDefined)
    .filter((collectionItem) => !!collectionItem.data);

  return { items: collectionItemsExpanded, nextCursor };
};

// Who authored the entity itself. `removeCollectionItem` lets an author pull their own work out of
// any collection, so the flag below has to account for them or the action is authorized on the
// server and missing from the UI.
async function getCollectionItemOwnerId({
  modelId,
  imageId,
  articleId,
  postId,
  model3dId,
}: {
  modelId?: number;
  imageId?: number;
  articleId?: number;
  postId?: number;
  model3dId?: number;
}): Promise<number | null> {
  if (modelId) return getEntityOwnerId('Model', modelId);
  if (imageId) return getEntityOwnerId('Image', imageId);
  if (postId) return getEntityOwnerId('Post', postId);
  if (articleId) return getEntityOwnerId('Article', articleId);
  if (model3dId) return getEntityOwnerId('Model3D', model3dId);
  return null;
}

export const getUserCollectionItemsByItem = async ({
  input,
}: {
  input: GetUserCollectionItemsByItemSchema & { userId: number; isModerator?: boolean };
}) => {
  const { userId, isModerator, modelId, imageId, articleId, postId, model3dId, excludeArchived } =
    input;

  const userCollections = await getUserCollectionsWithPermissions({
    input: {
      permissions: [
        CollectionContributorPermission.ADD,
        CollectionContributorPermission.ADD_REVIEW,
        CollectionContributorPermission.MANAGE,
      ],
      userId,
      excludeArchived,
    },
  });

  if (userCollections.length === 0) return [];

  const entityOwnerId = await getCollectionItemOwnerId({
    modelId,
    imageId,
    articleId,
    postId,
    model3dId,
  });
  const ownsEntity = entityOwnerId !== null && entityOwnerId === userId;

  const collectionItems = await dbRead.collectionItem.findMany({
    select: {
      collectionId: true,
      addedById: true,
      tagId: true,
      collection: {
        select: {
          userId: true,
          read: true,
        },
      },
    },
    where: {
      collectionId: {
        in: userCollections.map((c) => c.id),
      },
      OR: [{ modelId }, { imageId }, { postId }, { articleId }, { model3dId }],
    },
  });

  return Promise.all(
    collectionItems.map(async (collectionItem) => {
      const permission = await getUserCollectionPermissionsById({
        id: collectionItem.collectionId,
        userId,
        isModerator,
      });

      return {
        ...collectionItem,
        addedById: collectionItemAddedByIdForViewer({
          addedById: collectionItem.addedById,
          permissions: permission,
          viewerId: userId,
        }),
        canRemoveItem:
          collectionItem.addedById === userId || ownsEntity || permission.manage || !!isModerator,
      };
    })
  );
};

export const deleteCollectionById = async ({
  id,
  userId,
  isModerator,
}: GetByIdInput & { userId: number; isModerator?: boolean }) => {
  const collectionDeleteFindArgs = {
    // Confirm the collection belongs to the user:
    where: { id, userId: isModerator ? undefined : userId },
    select: { id: true, mode: true, userId: true },
  } as const;
  const collection = await dbRead.collection
    .findFirstOrThrow(collectionDeleteFindArgs)
    .catch(() => {
      dbReadFallbackCounter.inc({ entity: 'collection', caller: 'deleteCollectionById' });
      return dbWrite.collection.findFirstOrThrow(collectionDeleteFindArgs);
    });

  if (collection.mode === CollectionMode.Bookmark) {
    throw throwBadRequestError('You cannot delete a bookmark collection');
  }

  await detachPostsFromCollection(id);

  const res = await dbWrite.collection.delete({ where: { id } });
  await userCollectionCountCache.refresh(collection.userId);

  // UserHubSource.targetId is polymorphic, so there is no foreign key to cascade
  // through — a hub would keep pointing at a collection that no longer exists and
  // go on filtering the feed by its id. Removing the sources here is what makes
  // the now-unreachable membership left in the search index harmless.
  await dbWrite.userHubSource.deleteMany({
    where: { type: UserHubSourceType.Collection, targetId: id },
  });

  await collectionsSearchIndex.queueUpdate([
    {
      id,
      action: SearchIndexUpdateQueueAction.Delete,
    },
  ]);

  // Route subsequent reads to primary so the user's collection list and
  // any cached detail page see the deletion immediately (phantom collection fix).
  await Promise.all([
    preventReplicationLag('collection', id),
    preventReplicationLag('userCollections', userId),
  ]);
  if (collection.mode === CollectionMode.Folder)
    await userFolderCountCache.refresh(collection.userId);

  return res;
};

export const addContributorToCollection = async ({
  collectionId,
  userId,
  targetUserId,
  permissions,
  permissionFlags,
}: {
  userId: number;
  targetUserId: number;
  collectionId: number;
  permissions?: CollectionContributorPermission[];
  /** The caller's flags for this collection, when it has already resolved them — skips the lookup. */
  permissionFlags?: CollectionContributorPermissionFlags;
}) => {
  // check if user can add contributors:
  const { followPermissions, manage, follow } =
    permissionFlags ?? (await getUserCollectionPermissionsById({ id: collectionId, userId }));

  if (!manage && !follow) {
    throw throwAuthorizationError(
      'You do not have permission to add contributors to this collection.'
    );
  }

  // The upsert REPLACES the target's permissions, so without this any follower of a
  // community collection could rewrite a manager's row and strip their MANAGE.
  // Mirrors removeContributorFromCollection's guard.
  if (targetUserId !== userId && !manage) {
    throw throwAuthorizationError(
      'You do not have permission to add contributors to this collection.'
    );
  }

  const contributorPermissions =
    permissions && permissions.length > 0 ? permissions : followPermissions;

  if (!contributorPermissions.length) {
    return; // Can't add this user as contributor due to lacking permissions.
  }

  return dbWrite.collectionContributor.upsert({
    where: { userId_collectionId: { userId: targetUserId, collectionId } },
    create: { userId: targetUserId, collectionId, permissions: contributorPermissions },
    update: { permissions: contributorPermissions },
  });
};

export const removeContributorFromCollection = async ({
  userId,
  targetUserId,
  collectionId,
}: {
  userId: number;
  targetUserId: number;
  collectionId: number;
}) => {
  const { manage } = await getUserCollectionPermissionsById({
    id: collectionId,
    userId,
  });

  if (!manage && targetUserId !== userId) {
    throw throwAuthorizationError(
      'You do not have permission to remove contributors from this collection.'
    );
  }
  try {
    return await dbWrite.collectionContributor.delete({
      where: {
        userId_collectionId: {
          userId: targetUserId,
          collectionId,
        },
      },
    });
  } catch {
    // Ignore errors
  }
};

export const getAvailableCollectionItemsFilterForUser = ({
  statuses,
  permissions,
  userId,
}: {
  statuses?: CollectionItemStatus[];
  permissions: CollectionContributorPermissionFlags;
  userId?: number;
}) => {
  const rawAND: Prisma.Sql[] = [];
  const AND: Prisma.Enumerable<Prisma.CollectionItemWhereInput> = [];

  // A user with relevant permissions can filter & manage these permissions
  if ((permissions.manage || permissions.isOwner) && statuses) {
    AND.push({ status: { in: statuses } });
    rawAND.push(
      Prisma.sql`ci."status" IN (${Prisma.raw(
        statuses.map((s) => `'${s}'::"CollectionItemStatus"`).join(',')
      )})`
    );

    return {
      AND,
      rawAND,
    };
  }

  if (userId) {
    AND.push({
      OR: [
        { status: CollectionItemStatus.ACCEPTED },
        { AND: [{ status: CollectionItemStatus.REVIEW }, { addedById: userId }] },
      ],
    });

    rawAND.push(
      Prisma.sql`(ci."status" = ${CollectionItemStatus.ACCEPTED}::"CollectionItemStatus" OR (ci."status" = ${CollectionItemStatus.REVIEW}::"CollectionItemStatus" AND ci."addedById" = ${userId}))`
    );
  } else {
    AND.push({ status: CollectionItemStatus.ACCEPTED });
    rawAND.push(Prisma.sql`ci."status" = ${CollectionItemStatus.ACCEPTED}::"CollectionItemStatus"`);
  }

  return { AND, rawAND };
};

export const COLLECTION_AI_REVIEW_KEY_PREFIX = 'collection-ai-review:';
export const collectionAiReviewKey = (collectionId: number) =>
  `${COLLECTION_AI_REVIEW_KEY_PREFIX}${collectionId}`;

// The prompt is deliberately not in the repo: it describes exactly which signals reject versus
// escalate, and this repository is public.
export const getCollectionAiReviewDefaultPrompt = async () => {
  const row = await dbRead.keyValue.findUnique({
    where: { key: `${COLLECTION_AI_REVIEW_KEY_PREFIX}default` },
    select: { value: true },
  });
  const value = row?.value as { prompt?: string } | null;
  return value?.prompt ?? '';
};

export const getCollectionAiReview = async (collectionId: number) => {
  const row = await dbRead.keyValue.findUnique({
    where: { key: collectionAiReviewKey(collectionId) },
    select: { value: true },
  });
  if (!row) return null;

  const parsed = collectionAiReviewSchema.safeParse(row.value);
  return parsed.success ? parsed.data : null;
};

export const setCollectionAiReview = async ({
  collectionId,
  aiReview,
}: SetCollectionAiReviewInput) => {
  const collection = await dbRead.collection.findUnique({
    where: { id: collectionId },
    select: { id: true },
  });
  if (!collection) throw throwNotFoundError('No collection with id ' + collectionId);

  const key = collectionAiReviewKey(collectionId);
  await dbWrite.keyValue.upsert({
    where: { key },
    create: { key, value: aiReview },
    update: { value: aiReview },
  });

  return aiReview;
};

export const updateCollectionItemsStatus = async ({
  input,
  userId,
  isModerator,
  isSystem,
  rejectionDetail,
  csamReview = false,
}: {
  input: UpdateCollectionItemsStatusInput;
  userId: number;
  isModerator?: boolean;
  csamReview?: boolean;
  /**
   * In-process callers (the AI review job) act as the system user, which holds no contributor row.
   * Never accept this from a tRPC input.
   */
  isSystem?: boolean;
  /**
   * Free text shown to the submitter, for the reasons that have no fixed copy. Deliberately not
   * part of the wire schema: a reviewer writes about someone else's entry, so only the AI review
   * job supplies this. Never accept it from a tRPC input.
   */
  rejectionDetail?: string;
}) => {
  const { collectionId, status, rejectionReason } = input;
  let { collectionItemIds } = input;

  const isRejection = status === CollectionItemStatus.REJECTED;
  const persistedReason = isRejection ? rejectionReason ?? null : null;
  // Only the detail-backed reasons ever read the detail back, so anything else would leave text
  // on the row that no surface displays.
  const persistedDetail =
    persistedReason && DETAIL_BACKED_REASONS.has(persistedReason)
      ? rejectionDetail?.trim() || null
      : null;
  const reason = resolveRejectionCopy({ reason: persistedReason, detail: persistedDetail });

  // Check if collection actually exists before anything
  const collection = await dbWrite.collection.findUnique({
    where: { id: collectionId },
    select: { id: true, type: true, mode: true, name: true, metadata: true },
  });

  if (!collection) throw throwNotFoundError('No collection with id ' + collectionId);

  if (!isSystem) {
    const { manage, isOwner } = await getUserCollectionPermissionsById({
      id: collectionId,
      userId,
      isModerator,
    });

    if (!manage && !isOwner)
      throw throwAuthorizationError(
        'You do not have permissions to manage contributor item status.'
      );
  }

  // Ahead of every write, the rescan an approval queues included.
  let imageItemIds: number[] = [];
  if (status === CollectionItemStatus.ACCEPTED && collectionItemIds.length > 0) {
    const imageItems = await dbWrite.$queryRaw<{ id: number; imageId: number }[]>`
      SELECT id, "imageId" FROM "CollectionItem"
      WHERE "collectionId" = ${collectionId} AND id = ANY(${collectionItemIds}::int[])
        AND "imageId" IS NOT NULL
    `;
    const imageIds = imageItems.map((item) => item.imageId);
    imageItemIds = imageItems.map((item) => item.id);
    if (!isSystem) await assertMayLoosenImagesAs(imageIds, { isModerator, csamReview });
    else {
      // The AI review accepts the rest and leaves a withheld entry as it is.
      const withheld = await withheldImageIds(imageIds, { csamReview: false });
      const withheldItemIds = new Set(
        imageItems.filter((item) => withheld.has(item.imageId)).map((item) => item.id)
      );
      collectionItemIds = collectionItemIds.filter((id) => !withheldItemIds.has(id));
    }
  }

  const collectionMetadata = collection.metadata as CollectionMetadataSchema;

  if (status === CollectionItemStatus.ACCEPTED) {
    if (collectionMetadata?.judgesCanScoreEntries) {
      const exists = await dbRead.collectionItem.findFirst({
        where: {
          id: { in: collectionItemIds },
          scores: {
            none: {},
          },
        },
      });

      if (exists) {
        throw throwBadRequestError(
          'Some of the items selected do not have scores. Please ensure all items have scores before approving them.'
        );
      }
    }

    // Approval needs a judge's rating, not only a level: a scan sets the level on its own.
    if (
      collectionMetadata?.judgesApplyBrowsingLevel &&
      collection.type === CollectionType.Image &&
      collectionItemIds.length > 0
    ) {
      // Why an unblocked item can't be approved yet, held first: `held` (for moderator review),
      // `failed` (its scan), `scanning` (waiting on a verdict, or never scanned: queued below).
      const unrated = await dbWrite.$queryRaw<
        { imageId: number; state: 'held' | 'failed' | 'scanning' | null }[]
      >`
        SELECT i.id AS "imageId", CASE
          WHEN i."blockedFor" IS NOT NULL OR i."nsfwLevel" = ${NsfwLevel.Blocked} THEN NULL
          WHEN i."needsReview" IS NOT NULL THEN 'held'
          WHEN i.ingestion IN (
            ${ImageIngestionStatus.Error}::"ImageIngestionStatus",
            ${ImageIngestionStatus.NotFound}::"ImageIngestionStatus"
          ) THEN 'failed'
          WHEN i.ingestion IN (
            ${ImageIngestionStatus.Pending}::"ImageIngestionStatus",
            ${ImageIngestionStatus.Rescan}::"ImageIngestionStatus",
            ${ImageIngestionStatus.PendingManualAssignment}::"ImageIngestionStatus"
          ) OR NOT ${hasScanWorkflowSql('i')} THEN 'scanning'
        END AS state
        FROM "CollectionItem" ci
        JOIN "Image" i ON i.id = ci."imageId"
        WHERE ci."collectionId" = ${collectionId}
          AND ci.id IN (${Prisma.join(collectionItemIds)})
          AND NOT ${judgeRatedSql('i', collectionId)}
      `;

      if (unrated.length) {
        const { failed, spent } = await queueNeverScannedRescan(
          unrated.filter((r) => r.state === 'scanning').map((r) => r.imageId),
          Prisma.sql`p."collectionId" = ${collectionId}`
        );
        if (unrated.some((r) => r.state === 'held'))
          throw throwBadRequestError(
            'Some of the items selected are waiting for moderator review.'
          );
        if (failed.length || spent.length || unrated.some((r) => r.state === 'failed'))
          throw throwBadRequestError(
            'The scan failed for some of the items selected; ask a moderator.'
          );
        if (unrated.some((r) => r.state === 'scanning'))
          throw throwBadRequestError(
            'Some of the items selected are still being scanned. Try again shortly.'
          );
        throw throwBadRequestError(
          'Some of the items selected have not been given a NSFW rating. Please ensure all items have a NSFW rating before approving them.'
        );
      }
    }
  }

  const isReviewOutcome =
    status === CollectionItemStatus.ACCEPTED || status === CollectionItemStatus.REJECTED;

  // Capture prior state before the status write so we only notify on real transitions.
  let priorItems =
    isReviewOutcome && collectionItemIds.length > 0
      ? await dbWrite.collectionItem.findMany({
          where: { id: { in: collectionItemIds }, collectionId },
          select: {
            id: true,
            addedById: true,
            note: true,
            status: true,
            rejectionReason: true,
            rejectionDetail: true,
            imageId: true,
            articleId: true,
            modelId: true,
            postId: true,
          },
        })
      : [];

  // Rejecting an entry you added yourself removes it. A REJECTED row records a decision about
  // someone else's submission (it blocks a resubmit and carries the reason they are sent); on
  // your own entry it only hides it, and leaves it counted as saved. An auto-featured row stays
  // a tombstone, as in `removeCollectionItem`. Contests keep the row: the daily-challenge job
  // refunds paid review fees from REJECTED entries.
  if (isRejection && !isSystem && collection.mode !== CollectionMode.Contest) {
    const ownItems = priorItems.filter((item) => item.addedById === userId);
    const autoFeatureUserId = ownItems.length ? await getAutoFeatureUserId() : null;
    const removable = ownItems.filter((item) => !isAutoFeaturedRow(item, autoFeatureUserId));
    if (removable.length) {
      const removableIds = removable.map((item) => item.id);
      await dbWrite.collectionItem.deleteMany({
        where: { id: { in: removableIds }, collectionId, addedById: userId },
      });
      const imageIds = removable.flatMap((item) => (item.imageId ? [item.imageId] : []));
      if (imageIds.length) await bustContestCollectionItemsCache(imageIds);
      const removed = new Set(removableIds);
      collectionItemIds = collectionItemIds.filter((id) => !removed.has(id));
      priorItems = priorItems.filter((item) => !removed.has(item.id));
    }
  }

  let written = priorItems;
  let withheldItemIds: number[] = [];
  if (collectionItemIds.length > 0) {
    const fence =
      status === CollectionItemStatus.ACCEPTED
        ? Prisma.raw(
            `AND ${notWithheldImageSql(
              '"CollectionItem"."imageId"',
              isModerator && !isSystem ? { csamReview } : { csamReview: false }
            )}`
          )
        : Prisma.empty;
    const updated = await dbWrite.$queryRaw<{ id: number }[]>`
      UPDATE "CollectionItem"
      SET "reviewedById" = ${userId},
      "reviewedAt" = ${new Date()},
      "updatedAt" = ${new Date()},
      "status" = ${status}::"CollectionItemStatus",
      "rejectionReason" = ${persistedReason}::"CollectionItemRejectionReason",
      "rejectionDetail" = ${persistedDetail}
      WHERE "collectionId" = ${collectionId} AND "id" IN (${Prisma.join(collectionItemIds)})
        ${fence}
      RETURNING id
    `;
    const updatedIds = new Set(updated.map((r) => r.id));
    written = priorItems.filter((item) => updatedIds.has(item.id));
    // An image entry the UPDATE skipped was withheld meanwhile or deleted meanwhile.
    withheldItemIds = imageItemIds.filter(
      (id) => collectionItemIds.includes(id) && !updatedIds.has(id)
    );
    await bustContestCollectionItemsCacheForItems([...updatedIds]);
  }

  if (written.length > 0) {
    const notificationType =
      status === CollectionItemStatus.ACCEPTED
        ? 'collection-item-accepted'
        : 'collection-item-rejected';

    await Promise.all(
      written.map(async (item) => {
        // A re-reject rewrites the stored reason, so "same status" alone is not a no-op: without
        // the copy comparison the row would end up disagreeing with the sentence the submitter read.
        const isNoop =
          item.status === status &&
          resolveRejectionCopy({
            reason: item.rejectionReason,
            detail: item.rejectionDetail,
          }) === reason;

        // Skip missing submitter, self-review, and no-op reviews.
        if (!item.addedById || item.addedById === userId || isNoop) return;

        await createNotification({
          type: notificationType,
          userId: item.addedById,
          category: NotificationCategory.Update,
          key: `${notificationType}:${item.id}:${crypto.randomUUID()}`,
          details: {
            status,
            reason,
            collectionId: collection.id,
            collectionName: collection.name,
            imageId: item.imageId,
            articleId: item.articleId,
            modelId: item.modelId,
            postId: item.postId,
          },
        });
      })
    );
  }

  // Send back the collection to update/invalidate state accordingly, and, to a moderator or the AI
  // review only, the entries left in place. A manager is not told which entries are withheld.
  return { ...collection, withheldItemIds: isModerator || isSystem ? withheldItemIds : [] };
};

/**
 * Accepted-item counts per collection.
 *
 * `browsingLevel` is OPTIONAL and defaults to today's behaviour — omit it and the
 * emitted SQL is the unclamped query this function has always run (only the table
 * alias is new), so every existing caller is unaffected. Supply it and the result
 * is the CLAMPED count: how many items a viewer at that maturity ceiling can
 * actually see.
 *
 * 🔴 THE CLAMPED FORM IS EXACT AND EXPENSIVE — CHECK THE POPULATION BEFORE USING
 * IT. Unclamped, this is an Index Only Scan on the covering (collectionId, status)
 * index with no heap access; the clamp's join to "Image" forfeits that index and
 * becomes a nested loop over every accepted item. Measured on a production-scale
 * replica: 85 ms unclamped vs 2829 ms clamped over one App Blocks discovery
 * over-fetch window (97 collections, 298,469 accepted items). Its one production
 * caller is `mode=mine` of the blocks collections endpoint, whose population is
 * the subject's own already-sliced collections — bounded, and nothing like the
 * popularity-sorted discovery window. Public discovery deliberately does NOT use
 * it; it samples instead (`getCollectionPlayableSample`).
 *
 * 🔴 THIS FUNCTION IS NOT IMAGE-ONLY, AND THE CLAMP MUST NOT MAKE IT SO. The row
 * filter keeps anything with an `imageId` OR `modelId` OR `postId` OR `articleId` OR
 * `model3dId`, so model / post / article / 3D model collections are counted here
 * too. `nsfwLevel` lives on `Image`, so an INNER `JOIN "Image"` would silently
 * return 0 for every one of those collections. Hence a LEFT JOIN plus an explicit `ci."imageId" IS NULL`
 * escape: a non-image item has no image maturity to test and is kept
 * unconditionally.
 *
 * An item whose `imageId` points at a row that no longer exists yields a NULL
 * `nsfwLevel`, and both halves of the bitwise test are NULL → the item is NOT
 * counted. That is deliberate and fail-closed: an image we cannot rate is one we
 * cannot promise is playable, and it matches `getFallbackCoverImages`, whose
 * inner join drops the same row.
 *
 * The maturity test itself is BITWISE (`nsfwLevel & browsingLevel != 0`, plus
 * unrated 0) — the identical authority the images service, the collection detail
 * path and `getFallbackCoverImages` use. A `<=` would be wrong: level 29 is a
 * mixed bucket that intersects a SFW ceiling.
 */
export function getCollectionItemCount({
  collectionIds: ids,
  status,
  browsingLevel,
}: {
  collectionIds: number[];
  status?: CollectionItemStatus;
  browsingLevel?: number;
}) {
  if (ids.length === 0) return [] as { id: number; count: number }[];

  const where = [Prisma.sql`ci."collectionId" IN (${Prisma.join(ids)})`];
  if (status) where.push(Prisma.sql`ci."status" = ${status}::"CollectionItemStatus"`);
  // `!= null`, NOT truthiness: a ceiling of 0 is a real (if degenerate) ceiling
  // that permits only unrated items, and `if (browsingLevel)` would silently read
  // it as "no clamp" — i.e. return the FULL count for the most restrictive viewer.
  if (browsingLevel != null)
    where.push(
      Prisma.sql`(ci."imageId" IS NULL OR (i."nsfwLevel" & ${browsingLevel}) != 0 OR i."nsfwLevel" = 0)`
    );

  // Joined only when clamping, so the unclamped plan every existing caller relies
  // on is untouched.
  const join =
    browsingLevel != null ? Prisma.sql`LEFT JOIN "Image" i ON i."id" = ci."imageId"` : Prisma.empty;

  return dbRead.$queryRaw<{ id: number; count: number }[]>`
    SELECT ci."collectionId" as "id", COUNT(*) as "count"
    FROM "CollectionItem" ci
    ${join}
    WHERE ${Prisma.sql`${Prisma.join(where, ' AND ')}`}
      AND (ci."imageId" IS NOT NULL OR ci."modelId" IS NOT NULL OR ci."postId" IS NOT NULL OR ci."articleId" IS NOT NULL OR ci."model3dId" IS NOT NULL)
    GROUP BY ci."collectionId"
  `;
}

export function getContributorCount({ collectionIds: ids }: { collectionIds: number[] }) {
  if (ids.length === 0) return [] as { id: number; count: number }[];

  const where = [Prisma.sql`"collectionId" IN (${Prisma.join(ids)})`];

  return dbRead.$queryRaw<{ id: number; count: number }[]>`
    SELECT "collectionId" as "id", COUNT(*) as "count"
    FROM "CollectionContributor"
    WHERE ${Prisma.sql`${Prisma.join(where, ' AND ')}`}
    GROUP BY "collectionId"
  `;
}

// Every challenge lookup behind an entry gate reads a missing row as "no rule applies", so it must
// not come from a replica that can lag the challenge's creation or a status change.
const challengeGateDb = dbWrite;

// The challenge an entry fee on this collection is charged against. Shared by the charge and the
// impersonation refusal so both look up the same challenge.
const feeChallengeWhere = (collectionId: number) => ({
  collectionId,
  source: ChallengeSource.User,
  status: ChallengeStatus.Active,
});

// The active source=User challenge for the collection. No entryFee > 0 filter: free-entry
// challenges are counted too (chargeEntryFees returns every image as paid).
const findFeeChallenge = (collectionId: number) =>
  challengeGateDb.challenge.findFirst({
    where: feeChallengeWhere(collectionId),
    select: { id: true, entryFee: true, buzzType: true },
  });

/**
 * Refuses, with the entry save's own message, a member whose balance cannot cover the entry fee
 * for `imageIds`, plus `spentFirst` when that is charged to the same account before the save.
 * Writes and charges nothing; the save still charges, and decides a balance that drops in between.
 */
export const assertCanPayContestEntryFee = async ({
  collectionId,
  userId,
  imageIds,
  spentFirst,
}: {
  collectionId: number;
  userId: number;
  imageIds: number[];
  spentFirst?: { amount: number; spendType: BuzzSpendType };
}) => {
  if (imageIds.length === 0) return;
  const feeChallenge = await findFeeChallenge(collectionId);
  if (!feeChallenge || feeChallenge.entryFee <= 0) return;
  const accountType = feeChallenge.buzzType === 'green' ? 'green' : 'yellow';
  const { getUserBuzzAccount } = await import('~/server/services/buzz.service');
  const [account] = await getUserBuzzAccount({ accountId: userId, accountType });
  const alsoSpent = spentFirst?.spendType === accountType ? spentFirst.amount : 0;
  if ((account?.balance ?? 0) < feeChallenge.entryFee * imageIds.length + alsoSpent)
    throw throwInsufficientFundsError('You do not have enough Buzz to pay the entry fee.');
};

// Charge the active user-challenge entry fee for `imageIds` on this collection, if any.
// Idempotent per (challenge, image) — see chargeEntryFees. No-op for empty input or collections
// without an Active fee challenge. Returns the paid/unpaid partition when a charge ran; entry
// fees are NEVER refunded (see challenge-funding.ts), so callers must commit only
// `paidImageIds` — an unpaid image self-heals if the user retries.
//
// Moderators are charged like everyone else: a fee-exempt entry is still eligible to win, so it
// would pay out from a pool it never funded (challenge 413 completed with 2 mod entries and a
// prizePool of 0).
const chargeContestEntryFeesForCollection = async ({
  collectionId,
  userId,
  imageIds,
  feeChallenge: knownFeeChallenge,
}: {
  collectionId: number;
  userId: number;
  imageIds: number[];
  /** Already looked up by the caller (null: none). */
  feeChallenge?: Awaited<ReturnType<typeof findFeeChallenge>>;
}) => {
  if (imageIds.length === 0) return undefined;
  const feeChallenge =
    knownFeeChallenge !== undefined ? knownFeeChallenge : await findFeeChallenge(collectionId);
  if (!feeChallenge) return undefined;
  const { chargeEntryFees } = await import('~/server/games/daily-challenge/challenge-funding');
  const buzzType = feeChallenge.buzzType === 'green' ? 'green' : 'yellow';
  const result = await chargeEntryFees({
    challengeId: feeChallenge.id,
    collectionId,
    userId,
    imageIds,
    entryFee: feeChallenge.entryFee,
    fromAccountType: buzzType,
  });
  // Single chokepoint for the entry funnel: count each committable entry once (both fee paths —
  // the non-defer validate path and the deferred bulkSaveItems path — flow through here, so no
  // double count). paidImageIds are the images actually charged (paid) or all images (free).
  recordChallengeEntrySubmitted({
    source: 'User',
    buzzType,
    paid: feeChallenge.entryFee > 0,
    count: result.paidImageIds.length,
  });
  return result;
};

export const validateContestCollectionEntry = async ({
  collectionId,
  userId,
  isModerator,
  metadata,
  articleIds = [],
  modelIds = [],
  imageIds = [],
  postIds = [],
  // A caller that writes the entry itself defers the entry-fee charge until AFTER the CollectionItem
  // write (so a failed save can't leave a paid-but-missing entry).
  deferEntryFeeCharge = false,
  // `userChallenges` for the submitting user. Defaults to denied: entries arrive through the
  // generic collection mutations, so a caller that forgets to thread the flag must fail closed.
  canAccessUserChallenges = false,
  impersonatedBy,
}: {
  collectionId: number;
  userId: number;
  isModerator?: boolean;
  metadata?: CollectionMetadataSchema;
  articleIds?: number[];
  modelIds?: number[];
  imageIds?: number[];
  postIds?: number[];
  deferEntryFeeCharge?: boolean;
  canAccessUserChallenges?: boolean;
  impersonatedBy: number | null | undefined;
}) => {
  if (await isParticipationBanned(userId)) throw throwBadRequestError(PARTICIPATION_BANNED_MESSAGE);

  // An entry fee spends the user's Buzz, so an impersonated session may not pay one. Checked before
  // any caller writes, against the challenge the fee would be charged on, and only when it has a fee.
  if (impersonatedBy != null && imageIds.length > 0) {
    const feeChallenge = await challengeGateDb.challenge.findFirst({
      where: { ...feeChallengeWhere(collectionId), entryFee: { gt: 0 } },
      select: { id: true },
    });
    if (feeChallenge)
      assertNotImpersonating({ impersonatedBy }, ACTION_UNAVAILABLE_WHILE_IMPERSONATING);
  }

  // The source=User challenge (if any) that owns this collection. One lookup, reused by the flag
  // gate, the block gate, and the accepting-entries timing gate below — System/Mod (daily) and
  // community-contest collections have no such row, so this is null for them.
  const userChallenge = await challengeGateDb.challenge.findFirst({
    where: { collectionId, source: ChallengeSource.User },
    select: { id: true, createdById: true, status: true },
  });

  // User-created challenges are still flag-gated, but entries reach this function through the
  // generic collection mutations, which carry no challenge-specific guard — so a direct link to
  // the challenge would otherwise be enough to submit. Scoped to source=User: ordinary contest
  // collections and System/Mod (daily) challenges are unaffected.
  if (!canAccessUserChallenges && userChallenge)
    throw throwAuthorizationError('This challenge is not currently available.');

  // Challenge creators may not enter their own challenge (self-dealing on the prize pool). Its own
  // lookup: it filters on createdById across ANY source, so it also catches a System/Mod challenge
  // the viewer created — which the source=User lookup above would miss.
  if (!isModerator) {
    const ownChallenge = await challengeGateDb.challenge.findFirst({
      where: { collectionId, createdById: userId },
      select: { id: true },
    });
    if (ownChallenge) {
      throw throwBadRequestError('You cannot submit entries to your own challenge.');
    }
  }

  // A viewer the challenge creator has blocked can't submit an entry — parity with the detail-page
  // block gate. Scoped to source=User (System/mod challenges have no owner); moderators exempt.
  if (!isModerator && userChallenge) {
    const blocked = await amIBlockedByUser({
      userId,
      targetUserId: userChallenge.createdById ?? undefined,
      // An entry is a write: confirm a cache "not blocked" on the primary.
      confirmOnPrimary: true,
    });
    if (blocked) throw throwBadRequestError('This challenge is not available.');
  }

  if (imageIds.length > 0) {
    const entryImages = await dbRead.image.findMany({
      where: { id: { in: imageIds } },
      select: { userId: true, nsfwLevel: true, modelRestricted: true },
    });
    // Runs before this function charges the entry fee; a refusal after the charge keeps the fee.
    if (!isModerator && entryImages.some((image) => image.userId !== userId)) {
      throw throwBadRequestError('You can only submit your own images to a contest.');
    }
    // No moderator exception: no one but the uploader would see the entry in the contest.
    if (entryImages.some(isRestrictedImage)) {
      throw throwBadRequestError(
        `This image can't be entered: ${RESTRICTED_IMAGE_REASON}. Please enter a different image.`
      );
    }
  }

  // Block re-submitting an image a challenge judge has already scored. Removal
  // hard-deletes the CollectionItem (erasing tag/score), so the judge's comment is the
  // durable "already judged" signal — across this and every other challenge. Limited to
  // challenge collections (target has a linked Challenge) so community contests are
  // unaffected. Scoped to genuine re-adds: an image still present as an entry is excluded,
  // so editing a post that re-saves its images doesn't fail.
  const isChallengeCollection =
    imageIds.length > 0 &&
    !isModerator &&
    !!(await challengeGateDb.challenge.findFirst({
      where: { collectionId },
      select: { id: true },
    }));
  if (isChallengeCollection) {
    const alreadyJudged = await dbRead.$queryRaw<{ imageId: number }[]>`
      SELECT DISTINCT cm."entityId" AS "imageId"
      FROM "CommentV3" cm
      JOIN "ChallengeJudge" cj ON cj."userId" = cm."userId"
      WHERE cm."entityType" = 'image' AND cm."parentId" IS NULL AND cm."deletedAt" IS NULL
        AND cm."entityId" IN (${Prisma.join(imageIds)})
        AND NOT EXISTS (
          SELECT 1 FROM "CollectionItem" ci
          WHERE ci."collectionId" = ${collectionId}
            AND ci."imageId" = cm."entityId"
            AND ci.status IN ('ACCEPTED', 'REVIEW')
        )
    `;
    if (alreadyJudged.length > 0) {
      throw throwBadRequestError(
        'This image has already been judged in a challenge and cannot be re-submitted. Please enter a new image.'
      );
    }
  }

  // User challenges accept entries only once Active — makes the entry WRITE agree with the fee
  // CHARGE (which already requires Active). No-op for daily/system/community collections.
  await assertUserChallengeAcceptingEntries(collectionId, userChallenge);

  if (!metadata) {
    return;
  }

  const savedItemsCount =
    (articleIds?.length ?? 0) +
    (modelIds?.length ?? 0) +
    (imageIds?.length ?? 0) +
    (postIds?.length ?? 0);

  if (metadata.maxItemsPerUser) {
    // check how many items user has created:
    const itemCount = await dbRead.collectionItem.count({
      where: {
        collectionId,
        addedById: userId,
        status: {
          in: [CollectionItemStatus.ACCEPTED, CollectionItemStatus.REVIEW],
        },
      },
    });

    if (itemCount + savedItemsCount > metadata.maxItemsPerUser && !isModerator) {
      throw throwBadRequestError(`You have reached the maximum number of items in collection`);
    }
  }

  if (
    (metadata.submissionStartDate && new Date(metadata.submissionStartDate) > new Date()) ||
    (metadata.submissionEndDate && new Date(metadata.submissionEndDate) < new Date())
  ) {
    throw throwBadRequestError('Collection is not accepting submissions at this time');
  }

  // You can only submit your own models to a contest. Enforced independently of the
  // submissionStartDate window below so it holds for windowless contests too.
  if (modelIds.length > 0 && !isModerator) {
    const submittedModels = await dbRead.model.findMany({
      where: { id: { in: modelIds } },
      select: { id: true, userId: true },
    });

    if (submittedModels.some((model) => model.userId !== userId)) {
      throw throwBadRequestError('You can only submit your own models to a contest.');
    }
  }

  const allowedBaseModels = metadata.baseModels?.filter(Boolean) ?? [];
  const submissionStartDate = metadata.submissionStartDate
    ? new Date(metadata.submissionStartDate)
    : undefined;

  if (modelIds.length > 0 && (allowedBaseModels.length > 0 || submissionStartDate)) {
    // Both contest rules must be met by ONE version, otherwise a stale SDXL model could qualify by
    // pairing an old allowed-base-model version with a throwaway version pushed during the window.
    // Keyed on the version's createdAt rather than publishedAt because publishedAt is reset by the
    // private-model round trip, which would let an untouched old model back in.
    const qualifyingVersion: Prisma.ModelVersionWhereInput = {
      status: { notIn: [ModelStatus.Deleted, ModelStatus.UnpublishedViolation] },
      ...(submissionStartDate ? { createdAt: { gte: submissionStartDate } } : {}),
      ...(allowedBaseModels.length > 0 ? { baseModel: { in: allowedBaseModels } } : {}),
    };

    const invalidModels = await dbRead.model.findMany({
      where: {
        id: { in: modelIds },
        // Without base-model gating the version requirement exists only to keep pre-window models
        // out, so a model created during the window passes on the model row alone.
        ...(allowedBaseModels.length === 0 && submissionStartDate
          ? { createdAt: { lt: submissionStartDate } }
          : {}),
        modelVersions: { none: qualifyingVersion },
      },
      select: { id: true },
    });

    if (invalidModels.length > 0) {
      if (allowedBaseModels.length > 0) {
        throw throwBadRequestError(
          submissionStartDate
            ? `Some models have no version added during the submission period on an allowed base model. This contest accepts: ${allowedBaseModels.join(
                ', '
              )}.`
            : `Some models have no version on an allowed base model. This contest accepts: ${allowedBaseModels.join(
                ', '
              )}.`
        );
      }

      throw throwBadRequestError(
        `Some models predate the submission start date and have no version added during the submission period. Add a new version to enter an existing model.`
      );
    }
  }

  if (metadata.submissionStartDate) {
    // confirm items were created after the start date
    if (articleIds.length > 0) {
      const articles = await dbRead.article.findMany({
        where: {
          id: { in: articleIds },
          createdAt: { lt: new Date(metadata.submissionStartDate) },
        },
      });

      if (articles.length > 0) {
        throw throwBadRequestError(
          `Some articles were created before the submission start date. Please only upload items that were created after the submission period started.`
        );
      }
    }

    if (imageIds.length > 0) {
      const images = await dbRead.image.findMany({
        where: {
          id: { in: imageIds },
          createdAt: { lt: new Date(metadata.submissionStartDate) },
        },
      });

      if (images.length > 0) {
        throw throwBadRequestError(
          `Some images were created before the submission start date. Please only upload items that were created after the submission period started.`
        );
      }
    }

    if (postIds.length > 0) {
      const posts = await dbRead.post.findMany({
        where: {
          id: { in: postIds },
          createdAt: { lt: new Date(metadata.submissionStartDate) },
        },
      });

      if (posts.length > 0) {
        throw throwBadRequestError(
          `Some posts were created before the submission start date. Please only upload items that were created after the submission period started.`
        );
      }
    }
  }

  // Check the entry is not on a featured collection:
  // Only validate if there are items to check
  if (modelIds.length > 0 || imageIds.length > 0 || articleIds.length > 0 || postIds.length > 0) {
    const featuredCollections = await dbRead.collection.findMany({
      where: {
        userId: -1, // Civit
        mode: null, // Not contest or anything like that
        name: { contains: 'Featured' },
      },
      select: { id: true },
    });

    if (featuredCollections.length > 0) {
      // Build WHERE clause for only the populated item type
      // This allows PostgreSQL to use the hash index on the specific item ID field first
      const whereClause: Prisma.CollectionItemWhereInput = {
        collectionId: { in: featuredCollections.map((f) => f.id) },
      };

      if (modelIds.length > 0) {
        whereClause.modelId = { in: modelIds };
      } else if (imageIds.length > 0) {
        whereClause.imageId = { in: imageIds };
      } else if (articleIds.length > 0) {
        whereClause.articleId = { in: articleIds };
      } else if (postIds.length > 0) {
        whereClause.postId = { in: postIds };
      }

      // Query uses item-specific index first (hash lookup), then filters by collectionId
      const existingCollectionItemsOnFeaturedCollections = await dbRead.collectionItem.findFirst({
        select: { id: true },
        where: whereClause,
      });

      if (existingCollectionItemsOnFeaturedCollections) {
        throw throwBadRequestError(
          'At least one of the items provided is already featured by civitai and cannot be added to the contest.'
        );
      }
    }
  }

  if (imageIds.length > 0 && metadata.forcedBrowsingLevel) {
    // Check if the images have the correct browsing level
    const allowedLevels = parseBitwiseBrowsingLevel(metadata.forcedBrowsingLevel);
    const images = await dbRead.image.findMany({
      select: { id: true, nsfwLevel: true },
      where: { id: { in: imageIds } },
    });

    // filter images that are above the forced browsing level
    const invalidImages = images.filter(
      (image) => image.nsfwLevel !== 0 && !allowedLevels.includes(image.nsfwLevel)
    );
    if (invalidImages.length > 0) {
      throw throwBadRequestError(
        `Some images have a higher rating than the allowed for the contest. Please ensure all images have a rating of ${allowedLevels
          .map((level) => NsfwLevel[level])
          .join(' or ')}.`
      );
    }
  }

  // Participant cap (user challenges): new participants are rejected once the cap is reached;
  // existing participants may keep adding entries up to maxEntriesPerUser. Checked before any
  // charge so a capped-out user is never charged.
  if (!isModerator) {
    const cappedChallenge = await challengeGateDb.challenge.findFirst({
      where: { collectionId, status: 'Active', maxParticipants: { not: null } },
      select: { maxParticipants: true },
    });
    if (cappedChallenge?.maxParticipants) {
      const [counts] = await dbRead.$queryRaw<{ total: number; mine: number }[]>`
        SELECT
          COUNT(DISTINCT "addedById")::int AS total,
          (COUNT(DISTINCT "addedById") FILTER (WHERE "addedById" = ${userId}))::int AS mine
        FROM "CollectionItem"
        WHERE "collectionId" = ${collectionId}
      `;
      if (counts && counts.mine === 0 && counts.total >= cappedChallenge.maxParticipants) {
        throw throwBadRequestError(
          'This challenge has reached its maximum number of participants.'
        );
      }
    }
  }

  // Required resource: for challenges with configured modelVersionIds, every submitted image
  // must use at least one of them (OR logic — mirrors the promotion-time check in
  // challenge-rewards.ts:promoteChallengeEntries). Checked before the entry-fee charge below so
  // an off-resource image is never charged: previously this rule was enforced only at
  // promotion, after the fee already ran, and entry fees are never refunded (see
  // challenge-funding.ts) — so an off-resource submission was charged then silently rejected.
  if (imageIds.length > 0 && !isModerator) {
    const resourceChallenge = await challengeGateDb.challenge.findFirst({
      where: { collectionId, status: 'Active', modelVersionIds: { isEmpty: false } },
      select: { modelVersionIds: true },
    });
    if (resourceChallenge) {
      // `detected: true` only — the resource has to have been read out of the image's own generation
      // metadata. A `detected: false` row is asserted by the uploader, by either route that writes
      // one: linking the post to the model version (unrestricted — about half of version-linked
      // posts point at someone else's model), or `addResourceToPostImage`, which credits a resource
      // by hand and refuses on-site generations. Counting those would make the requirement
      // self-certifiable on a challenge with a real prize pool.
      const withRequiredResource = await dbRead.imageResourceNew.findMany({
        where: {
          imageId: { in: imageIds },
          modelVersionId: { in: resourceChallenge.modelVersionIds },
          detected: true,
        },
        select: { imageId: true },
        distinct: ['imageId'],
      });
      const validImageIds = new Set(withRequiredResource.map((r) => r.imageId));
      if (imageIds.some((id) => !validImageIds.has(id))) {
        throw throwBadRequestError(
          "This image doesn't use a required model for this challenge. The model has to be readable from the image's own generation metadata — a resource credited by hand doesn't count. Generate on site, or re-upload the image with its metadata intact."
        );
      }
      // Primary: a missing checkpoint row passes this check, and the fee below is never refunded.
      const incompatible = await getIncompatibleEntryImageIds(
        imageIds,
        resourceChallenge.modelVersionIds,
        dbWrite
      );
      if (incompatible.size > 0) throw throwBadRequestError(INCOMPATIBLE_BASE_MODEL_MESSAGE);
    }
  }

  // Entry fee: for user-created challenges, charge the participant once per submitted image
  // (idempotent per challenge+image). Runs only after all other validation has passed. Callers
  // that defer (saveItemInCollections, bulkSaveItems) charge after their write instead, to avoid a
  // paid-but-missing entry.
  if (!deferEntryFeeCharge) {
    const chargeResult = await chargeContestEntryFeesForCollection({
      collectionId,
      userId,
      imageIds,
    });
    if (chargeResult && chargeResult.unpaidImageIds.length > 0) {
      // Nothing was written yet, so aborting strands no entry. Any legs that DID charge stay
      // in the ledger (never refunded — see challenge-funding.ts) and complete idempotently
      // if the user retries with more Buzz.
      throw throwInsufficientFundsError(
        'You do not have enough Buzz to pay the entry fee for every submitted image.'
      );
    }
  }
};

const validateFeaturedCollectionEntry = async ({
  articleIds = [],
  modelIds = [],
  imageIds = [],
  postIds = [],
}: {
  articleIds?: number[];
  modelIds?: number[];
  imageIds?: number[];
  postIds?: number[];
}) => {
  // Check the entry is not on a contest collection
  // Only validate if there are items to check
  if (
    modelIds.length === 0 &&
    imageIds.length === 0 &&
    articleIds.length === 0 &&
    postIds.length === 0
  ) {
    return;
  }

  // Build the item filter clause based on which item type is provided
  let itemFilter: Prisma.Sql;
  if (modelIds.length > 0) {
    itemFilter = Prisma.sql`ci."modelId" IN (${Prisma.join(modelIds)})`;
  } else if (imageIds.length > 0) {
    itemFilter = Prisma.sql`ci."imageId" IN (${Prisma.join(imageIds)})`;
  } else if (articleIds.length > 0) {
    itemFilter = Prisma.sql`ci."articleId" IN (${Prisma.join(articleIds)})`;
  } else if (postIds.length > 0) {
    itemFilter = Prisma.sql`ci."postId" IN (${Prisma.join(postIds)})`;
  } else {
    return; // No items to check
  }

  // Use raw SQL to avoid Prisma's enum casting issue that prevents index usage
  // This query joins CollectionItem with Collection directly, using the Collection_contests
  // partial index for efficient Contest collection lookup
  const existingItems = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT ci.id
    FROM "CollectionItem" ci
    JOIN "Collection" c ON c.id = ci."collectionId"
    WHERE c.mode = 'Contest'::"CollectionMode"
      AND ${itemFilter}
    LIMIT 1
  `;

  if (existingItems.length > 0) {
    throw throwBadRequestError(
      'At least one of the items provided is already in a contest collection and cannot be added to the featured collections.'
    );
  }
};

export const bulkSaveItems = async ({
  input: {
    userId,
    collectionId,
    articleIds = [],
    modelIds = [],
    imageIds = [],
    postIds = [],
    tagId,
    isModerator,
    csamReview = false,
    canAccessUserChallenges,
    canUseMusic,
    folderAccess,
    ownerView,
    impersonatedBy,
  },
  permissions,
}: {
  input: BulkSaveCollectionItemsInput & {
    userId: number;
    isModerator?: boolean;
    csamReview?: boolean;
    canAccessUserChallenges?: boolean;
    canUseMusic?: boolean;
    folderAccess?: FolderWriteAccess;
    impersonatedBy: number | null | undefined;
    /** `credentialViews(ctx).asOwner`, for the added images' visibility check. */
    ownerView: boolean;
  };
  permissions: CollectionContributorPermissionFlags;
}) => {
  articleIds = uniq(articleIds);
  modelIds = uniq(modelIds);
  imageIds = uniq(imageIds);
  postIds = uniq(postIds);
  const collection = await dbRead.collection.findUnique({
    where: { id: collectionId },
    select: collectionWithoutImageSelect,
  });

  if (!collection) throw throwNotFoundError('No collection with id ' + collectionId);
  if (collection.type === CollectionType.Music)
    assertCanUseMusicCollections(canUseMusic, isModerator);
  for (const [type, ids] of [
    [CollectionType.Model, modelIds],
    [CollectionType.Image, imageIds],
    [CollectionType.Article, articleIds],
    [CollectionType.Post, postIds],
  ] as const) {
    if (ids.length)
      await assertFolderWriteAllowed({
        collectionIds: [collectionId],
        collections: [collection],
        userId,
        access: folderAccess,
        items: { type, ids },
      });
  }
  if (
    isModerator &&
    submissionStatus(permissions) === CollectionItemStatus.ACCEPTED &&
    imageIds.length > 0
  )
    await assertMayLoosenImages(imageIds, { csamReview });
  for (const [itemKey, ids] of [
    ['imageId', imageIds],
    ['postId', postIds],
    ['articleId', articleIds],
    ['modelId', modelIds],
  ] as const) {
    await assertCollectionItemsVisibleToViewer({ itemKey, ids, userId, isModerator, ownerView });
  }
  const inputTags = collection.tags?.filter((t) => !t.filterableOnly);

  if (
    inputTags.length > 0 &&
    !tagId &&
    !(collection.metadata as CollectionMetadataSchema)?.disableTagRequired
  ) {
    throw throwBadRequestError(
      'It is required to tag your entry in order for it to be added to this collection'
    );
  }

  if (collection.tags.length === 0 && tagId) {
    throw throwBadRequestError('This collection does not support tagging entries');
  }

  if (collection.tags.length > 0 && tagId && !collection.tags.find((t) => t.tag.id === tagId)) {
    throw throwBadRequestError('The tag provided is not allowed in this collection');
  }

  if (
    !permissions.isContributor &&
    !permissions.isOwner &&
    !(collection.metadata as CollectionMetadataSchema)?.disableFollowOnSubmission
  ) {
    // Make sure to follow the collection
    await addContributorToCollection({
      targetUserId: userId,
      userId: userId,
      collectionId,
    });
  }

  const metadata = (collection.metadata ?? {}) as CollectionMetadataSchema;

  if (collection.mode === CollectionMode.Contest) {
    await validateContestCollectionEntry({
      metadata,
      collectionId,
      userId,
      isModerator,
      canAccessUserChallenges,
      impersonatedBy,
      articleIds,
      modelIds,
      imageIds,
      postIds,
      // Charge the entry fee AFTER the write below (with rollback), not here.
      deferEntryFeeCharge: true,
    });
  }

  if (collection.userId == -1 && !collection.mode && collection.name.includes('Featured')) {
    // Assume it's a featured collection:
    await validateFeaturedCollectionEntry({
      articleIds,
      modelIds,
      imageIds,
      postIds,
    });
  }

  const status = submissionStatus(permissions);
  const baseData = {
    collectionId,
    addedById: userId,
    status,
    reviewedAt: status === CollectionItemStatus.ACCEPTED ? new Date() : null,
    reviewedById: status === CollectionItemStatus.ACCEPTED ? userId : null,
    tagId,
  };
  let data: Prisma.CollectionItemCreateManyInput[] = [];
  if (
    articleIds.length > 0 &&
    (collection.type === CollectionType.Article || collection.type === null)
  ) {
    const existingArticleIds = (
      await dbRead.collectionItem.findMany({
        select: {
          articleId: true,
          article: {
            select: {
              createdAt: true,
            },
          },
        },
        where: { articleId: { in: articleIds }, collectionId },
      })
    ).map((item) => item.articleId);

    data = articleIds
      .filter((id) => !existingArticleIds.includes(id))
      .map((articleId) => ({
        articleId,
        ...baseData,
      }));
  }

  if (
    modelIds.length > 0 &&
    (collection.type === CollectionType.Model || collection.type === null)
  ) {
    const existingModelIds = (
      await dbRead.collectionItem.findMany({
        select: { modelId: true },
        where: { modelId: { in: modelIds }, collectionId },
      })
    ).map((item) => item.modelId);

    data = modelIds
      .filter((id) => !existingModelIds.includes(id))
      .map((modelId) => ({
        modelId,
        ...baseData,
      }));
  }
  if (
    imageIds.length > 0 &&
    (collection.type === CollectionType.Image ||
      collection.type === CollectionType.Music ||
      collection.type === null)
  ) {
    const existingImageIds = (
      await dbRead.collectionItem.findMany({
        select: { imageId: true },
        where: { imageId: { in: imageIds }, collectionId },
      })
    ).map((item) => item.imageId);
    await assertCanSaveSongs(imageIds, canUseMusic, isModerator);
    // A playlist takes only the songs among them.
    const songIds =
      collection.type === CollectionType.Music
        ? new Set(
            (
              await dbRead.image.findMany({
                where: { id: { in: imageIds }, type: MediaType.audio },
                select: { id: true },
              })
            ).map((image) => image.id)
          )
        : null;

    data = imageIds
      .filter((id) => !existingImageIds.includes(id))
      .filter((id) => !songIds || songIds.has(id))
      .map((imageId) => ({
        imageId,
        ...baseData,
      }));
  }
  if (postIds.length > 0 && (collection.type === CollectionType.Post || collection.type === null)) {
    const existingPostIds = (
      await dbRead.collectionItem.findMany({
        select: { postId: true },
        where: { postId: { in: postIds }, collectionId },
      })
    ).map((item) => item.postId);

    data = postIds
      .filter((id) => !existingPostIds.includes(id))
      .map((postId) => ({
        postId,
        ...baseData,
      }));
  }

  // A system tag (filterableOnly) is never written to a new entry; items already in the collection
  // are skipped above, so a re-save carrying their current system tag still passes.
  if (data.length > 0 && tagId && !inputTags.some((t) => t.tag.id === tagId)) {
    throw throwBadRequestError('The tag provided is not allowed in this collection');
  }

  let count: number;
  let savedImageIds: number[];
  if (isModerator && status === CollectionItemStatus.ACCEPTED && data.some((d) => d.imageId)) {
    savedImageIds = await insertAcceptedImageItemsNotWithheld({
      collectionId,
      userId,
      tagId,
      imageIds: data.map((d) => d.imageId).filter(isDefined),
      csamReview,
    });
    count = savedImageIds.length;
  } else {
    const createItems = (tx: Prisma.TransactionClient) => tx.collectionItem.createMany({ data });
    ({ count } =
      collection.mode === CollectionMode.Contest
        ? await createItems(dbWrite)
        : await withCollectionSubmissionLimits(
            { userId, isModerator, collections: [{ id: collectionId, metadata }], items: data },
            createItems
          ));
    savedImageIds = data.map((d) => d.imageId).filter(isDefined);
  }
  await bustContestCollectionItemsCache(savedImageIds);

  // Entry fee (user challenges): charge AFTER the entries are written so a failed save never
  // leaves a paid-but-missing entry. Charges are idempotent per (challenge, image) and NEVER
  // refunded (see challenge-funding.ts) — on a partial charge we keep the paid entries and
  // roll back only the unpaid rows; a Buzz charge can't be undone by a Postgres rollback.
  if (collection.mode === CollectionMode.Contest) {
    const chargeImageIds = savedImageIds;
    const rollbackItems = async (imageIds: number[], originalError: unknown) => {
      await deleteUnpaidContestEntries(kyselyWrite, {
        collectionId,
        addedById: userId,
        imageIds,
      }).catch((rollbackError) => {
        // Rollback failed → unpaid entries persist. Surface loudly; the caller still throws
        // the original error so the user sees the real failure.
        logToAxiom({
          type: 'error',
          name: 'contest-entry-fee-rollback-failed',
          message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          stack: rollbackError instanceof Error ? rollbackError.stack : undefined,
          originalError: originalError instanceof Error ? originalError.message : undefined,
          collectionId,
          userId,
          imageIds,
        });
      });
      await bustContestCollectionItemsCache(imageIds);
    };

    let chargeResult;
    try {
      chargeResult = await chargeContestEntryFeesForCollection({
        collectionId,
        userId,
        imageIds: chargeImageIds,
      });
    } catch (e) {
      // Transport/service failure — per-image payment state is unknown, so remove every row
      // this call wrote (leaving one would risk an unpaid committed entry). Any legs that DID
      // charge stay in the ledger and settle as idempotency conflicts on retry.
      if (chargeImageIds.length > 0) await rollbackItems(chargeImageIds, e);
      throw e;
    }

    if (chargeResult && chargeResult.unpaidImageIds.length > 0) {
      await rollbackItems(chargeResult.unpaidImageIds, new Error('insufficient funds'));
      // The paid entries above stay committed, so tag and bust the cache before aborting
      // the request. The unpaid ones were just deleted and must NOT be tagged — a rolled-back
      // submission that stayed tagged would be filtered out of feeds for an entry that never
      // landed, with nothing to undo it.
      if (chargeResult.paidImageIds.length > 0) {
        await applyCollectionAutoTag(metadata, chargeResult.paidImageIds);
        await homeBlockCacheBust(HomeBlockType.Collection, collectionId);
      }
      throw throwInsufficientFundsError(
        chargeResult.paidImageIds.length > 0
          ? `You ran out of Buzz partway through: ${chargeResult.paidImageIds.length} ${
              chargeResult.paidImageIds.length === 1 ? 'entry was' : 'entries were'
            } submitted, ${chargeResult.unpaidImageIds.length} could not be paid for.`
          : 'You do not have enough Buzz to pay the entry fee.'
      );
    }
  }

  // Tag AFTER the entry-fee block, so anything rolled back for non-payment is never tagged.
  await applyCollectionAutoTag(metadata, savedImageIds);

  // After the entry-fee block, so an entry rolled back for non-payment is never announced.
  if (count > 0 && status === CollectionItemStatus.REVIEW) {
    await notifyCollectionSubmissionReceived({
      collections: [collection],
      submitterId: userId,
    });
  }

  // Bust AFTER the write so a concurrent read can't repopulate the cache with pre-write data.
  await homeBlockCacheBust(HomeBlockType.Collection, collectionId);

  // Check for challenge entry prize eligibility (Contest mode collections only)
  if (collection.mode === CollectionMode.Contest && count > 0) {
    // Dynamic import, but not a cycle cut: the cycle guards count dynamic imports (docs/dev/import-cycles.md).
    const { checkAndAwardEntryPrize } = await import(
      '~/server/games/daily-challenge/challenge-prize'
    );
    // Fire and forget - don't block the response
    checkAndAwardEntryPrize({ userId, collectionId }).catch(() => {
      // Silently ignore errors - prize distribution is not critical path
    });
  }

  // return imageIds for use in controller updateEntityMetrics
  return { count, imageIds: savedImageIds };
};

type ImageProps = {
  type: MediaType;
  id: number;
  createdAt: Date;
  name: string | null;
  url: string;
  hash: string | null;
  height: number | null;
  width: number | null;
  nsfwLevel: NsfwLevel;
  postId: number | null;
  index: number | null;
  scannedAt: Date | null;
  mimeType: string | null;
  meta: Prisma.JsonObject | null;
  userId: number;
  poi: boolean;
  minor: boolean;
  tosViolation: boolean;
} | null;

type CollectionImageRaw = {
  id: number;
  image: ImageProps | null;
  src: string | null;
};

export const getCollectionCoverImages = async ({
  collectionIds,
  imagesPerCollection,
  withMeta,
  browsingLevel,
  showsImage,
  viewer,
}: {
  collectionIds: number[];
  imagesPerCollection: number;
  /** Read each image's generation data (`meta`); without it `meta` is null and never read. */
  withMeta: boolean;
  browsingLevel: number;
  /** Who the covers are for: songs only for `canSeeSongs`, or their owner. */
  viewer: SessionUser | undefined;
  /** The viewer's browsing-tag filter, from `getShowcaseImageFilter`. */
  showsImage: (image: {
    userId?: number;
    poi?: boolean;
    minor?: boolean;
    tags?: number[];
  }) => boolean;
}) => {
  const imageSql = Prisma.sql`
    jsonb_build_object(
        'id', i."id",
        'index', i."index",
        'postId', i."postId",
        'name', i."name",
        'url', i."url",
        'nsfwLevel', i."nsfwLevel",
        'width', i."width",
        'height', i."height",
        'hash', i."hash",
        'createdAt', i."createdAt",
        'mimeType', i."mimeType",
        'scannedAt', i."scannedAt",
        'type', i."type",
        'meta', ${withMeta ? Prisma.sql`i."meta"` : Prisma.sql`NULL`},
        'userId', i."userId",
        'poi', i."poi",
        'minor', i."minor",
        'tosViolation', i."tosViolation"
      ) image
  `;

  const itemImages: CollectionImageRaw[] =
    collectionIds?.length > 0
      ? await dbRead.$queryRaw<CollectionImageRaw[]>`${collectionItemCoversSql({
          collectionIds,
          itemsPerCollection: imagesPerCollection,
          imageSql,
          // The string is dropped below with an image above the viewer's level.
          srcImageLevels: allBrowsingLevelsFlag,
          songsHidden: songsHiddenSql({ music: canSeeSongs(viewer), ownerId: viewer?.id }),
        })}`
      : [];
  const withinLevel = itemImages.filter(
    ({ image }) => image && isCoverWithinBrowsingLevel(image, browsingLevel)
  );
  // Past the L1: these ids decide which images are served.
  const imageIds = [...new Set(withinLevel.map(({ image }) => image?.id).filter(isDefined))];
  const imageTagsCache = await tagIdsForImagesCache.fetch(imageIds, { bypassLocal: true });
  const tagIdsByImage = new Map<number, number[]>(
    Object.values(imageTagsCache).map(({ imageId, tags }) => [imageId, tags])
  );
  // The cache keeps no entry for an untagged image, so a miss is read from the tag table: an image
  // it has no rows for is untagged.
  const missed = imageIds.filter((imageId) => !tagIdsByImage.has(imageId));
  if (missed.length) {
    for (const imageId of missed) tagIdsByImage.set(imageId, []);
    for (const row of await getImageTagRows(dbRead, missed))
      tagIdsByImage.get(row.imageId)?.push(row.tagId);
  }

  // An article's cover string carries no rating of its own: it is served only beside a cover
  // image that passed.
  return withinLevel.flatMap(({ id, image, src }) => {
    if (!image) return [];
    const tags = tagIdsByImage.get(image.id);
    if (!showsImage({ ...image, tags })) return [];
    return [
      {
        id,
        image: {
          ...omit(image, 'tosViolation'),
          tags: (tags ?? []).map((tagId) => ({ id: tagId })),
        },
        src,
      },
    ];
  });
};

type CollectionForMeta = { id: number; metadata: CollectionMetadataSchema | null };

export const getContestsFromEntity = async ({
  entityType,
  entityId,
}: {
  entityType: 'post' | 'article' | 'model' | 'image';
  entityId: number;
}) => {
  const entityToField = {
    post: 'postId',
    article: 'articleId',
    model: 'modelId',
    image: 'imageId',
  };

  if (!entityToField[entityType]) {
    return [] as CollectionForMeta[];
  }

  const contestEntries = await dbRead.$queryRaw<CollectionForMeta[]>`
    SELECT ci."collectionId" as "id", c."metadata"
    FROM "CollectionItem" ci
    JOIN "Collection" c ON c.id = ci."collectionId"
    WHERE ci."${Prisma.raw(entityToField[entityType])}" = ${entityId} AND c."mode" = 'Contest'
  `;

  return contestEntries;
};

/**
 * Who may take an item out of a collection: the item's owner, whoever added every one of its rows
 * (removal takes them all, so a submitter must not drop someone else's duplicate row with their
 * own), a manager or a moderator. Deliberately NOT `permissions.write` / `writeReview`: both are
 * granted to every authenticated user on a Public/Review-write collection regardless of ownership,
 * so honoring them let anyone delete anyone else's item; a write grant authorizes adding. The
 * added-by rule is what the save modal's own Remove action offers ("you added this").
 */
function canRemoveCollectionItem({
  ownsItem,
  rows,
  userId,
  permissions,
  isModerator,
}: {
  ownsItem: boolean;
  rows: { addedById: number | null }[];
  userId: number;
  permissions: { manage?: boolean };
  isModerator?: boolean;
}) {
  const addedByCaller = rows.length > 0 && rows.every((row) => row.addedById === userId);
  return ownsItem || addedByCaller || canRemoveAnyCollectionItem(permissions, isModerator);
}

export const removeCollectionItem = async ({
  userId,
  collectionId,
  itemId,
  type,
  isModerator,
  folderAccess,
  permissions: loadedPermissions,
}: Omit<RemoveCollectionItemInput, 'itemIds'> & {
  itemId: number;
  userId: number;
  isModerator?: boolean;
  folderAccess?: FolderWriteAccess;
  /** This user's permissions on this collection, when the caller already loaded them. */
  permissions?: CollectionContributorPermissionFlags;
}) => {
  const permissions =
    loadedPermissions ??
    (await getUserCollectionPermissionsById({
      id: collectionId,
      userId,
      isModerator,
    }));
  await assertFolderWriteAllowed({
    collectionIds: [collectionId],
    collections: [{ id: collectionId, mode: permissions.collectionMode, userId }],
    userId,
    access: folderAccess,
  });

  // A typed collection's own type wins. A type-NULL collection holds items of every type (see
  // `saveItemInCollections`), so a bare `itemId` is ambiguous there and the caller must name it.
  const collectionType = permissions.collectionType ?? type;
  if (!collectionType) {
    throw throwBadRequestError('Item type is required to remove an item from this collection');
  }

  let isOwner = false;
  const tableKey = collectionItemTable(collectionType);
  if (!tableKey) throw throwNotFoundError('Unable to determine collection type');

  const [item] = await dbRead.$queryRaw<{ userId: number }[]>`
    SELECT "userId" FROM "${Prisma.raw(tableKey)}" WHERE id = ${itemId}
  `;
  if (!item) throw throwNotFoundError('Item not found');

  isOwner = item.userId === userId;

  const idColumn = Prisma.raw(`"${tableKey.toLowerCase()}Id"`);

  // Decided here rather than as a SQL predicate: both columns are nullable, and
  // `NOT (addedById = X AND note LIKE Y)` is NULL — not TRUE — whenever `note` is NULL, so the
  // statement silently matched nothing and still reported success.
  // Unbounded: prod has a partial unique index per entity type, but those indexes exist in no
  // migration, and the statement this replaced deleted every matching row regardless.
  const existing = await dbWrite.$queryRaw<
    { id: number; addedById: number | null; note: string | null }[]
  >`
    SELECT id, "addedById", note
    FROM "CollectionItem"
    WHERE "collectionId" = ${collectionId} AND ${idColumn} = ${itemId}
  `;

  if (
    !canRemoveCollectionItem({
      ownsItem: isOwner,
      rows: existing,
      userId,
      permissions,
      isModerator,
    })
  ) {
    throw throwAuthorizationError(
      'You do not have permission to remove items from this collection.'
    );
  }

  if (existing.length) {
    // An automatically featured item is rejected rather than deleted. Deleting it would let the
    // next job run re-add the same image, since the job's dedupe is "is there already a row" —
    // so for these rows the tombstone IS the removal. REJECTED is invisible to the render path,
    // which defaults to ACCEPTED only.
    const autoFeatureUserId = await getAutoFeatureUserId();
    const isAuto = (row: (typeof existing)[number]) => isAutoFeaturedRow(row, autoFeatureUserId);

    const tombstoneIds = existing.filter(isAuto).map((row) => row.id);
    const deletableIds = existing.filter((row) => !isAuto(row)).map((row) => row.id);

    if (tombstoneIds.length) {
      await dbWrite.collectionItem.updateMany({
        where: { id: { in: tombstoneIds } },
        data: {
          status: CollectionItemStatus.REJECTED,
          reviewedById: userId,
          reviewedAt: new Date(),
        },
      });
    }

    if (deletableIds.length) {
      await dbWrite.collectionItem.deleteMany({ where: { id: { in: deletableIds } } });
    }
    if (tableKey === 'Image') await bustContestCollectionItemsCache([itemId]);
  }

  return {
    collectionId,
    itemId,
    type: collectionType,
  };
};

// Whether the caller's own collection holds their own work. The table comes from the item's id
// field, not `Collection.type`, which is NULL on folders.
export async function checkUserOwnsCollectionAndItem({
  item,
  collectionId,
  userId,
}: {
  item: Parameters<typeof getCollectionItemOwnerId>[0];
  collectionId: number;
  userId: number;
}) {
  const collection = await dbRead.collection.findFirst({
    where: { id: collectionId, userId },
    select: { id: true },
  });
  if (!collection) return false;

  return (await getCollectionItemOwnerId(item)) === userId;
}

export const setItemScore = async ({
  collectionItemId,
  userId,
  score,
}: SetItemScoreInput & { userId: number }) => {
  const collectionItem = await dbRead.collectionItem.findUnique({
    where: { id: collectionItemId },
    select: {
      id: true,
      imageId: true,
      collection: {
        select: { id: true, mode: true },
      },
    },
  });
  if (!collectionItem) throw throwNotFoundError('Collection item not found');
  if (!collectionItem.collection) throw throwNotFoundError('Collection not found');
  if (collectionItem.collection.mode !== CollectionMode.Contest)
    throw throwBadRequestError('This collection is not a contest collection');

  const itemScore = await dbWrite.collectionItemScore.upsert({
    where: { userId_collectionItemId: { userId, collectionItemId: collectionItem.id } },
    create: { userId, collectionItemId: collectionItem.id, score },
    update: { score },
  });
  await bustContestCollectionItemsCache([collectionItem.imageId]);

  return itemScore;
};

export const getCollectionItemById = ({ id }: GetByIdInput) => {
  const collectionItemFindArgs = {
    where: { id },
    include: {
      collection: true,
    },
  } as const;
  return dbRead.collectionItem.findUniqueOrThrow(collectionItemFindArgs).catch(() => {
    dbReadFallbackCounter.inc({ entity: 'collectionItem', caller: 'getCollectionItemById' });
    return dbWrite.collectionItem.findUniqueOrThrow(collectionItemFindArgs);
  });
};

export async function getCollectionEntryCount({
  collectionId,
  userId,
  isModerator,
}: {
  collectionId: number;
  userId: number;
  isModerator?: boolean;
}) {
  // A collection the viewer may neither read nor submit to answers as a missing one.
  const permission = await getUserCollectionPermissionsById({
    id: collectionId,
    userId,
    isModerator,
  });
  if (!canReadCollectionItems(permission) && !permission.write && !permission.writeReview)
    throw throwNotFoundError('Collection not found');

  const [collection] = await dbRead.$queryRaw<{ total: number }[]>`
    SELECT
      CAST(c.metadata->'maxItemsPerUser' as int) as total
    FROM "Collection" c
    WHERE c.id = ${collectionId}
  `;
  if (!collection) throw throwNotFoundError('Collection not found');

  const statuses = await dbRead.$queryRaw<{ status: CollectionItemStatus; count: number }[]>`
    SELECT
      "status",
      CAST(COUNT(*) as int) as "count"
    FROM "CollectionItem"
    WHERE "collectionId" = ${collectionId}
    AND "addedById" = ${userId}
    GROUP BY "status"
  `;

  const result: { [key in CollectionItemStatus]?: number } & { max: number } = {
    max: collection.total,
  };

  for (const { status, count } of statuses) result[status] = count;

  return result;
}

/**
 * A scanned, unblocked image a judge of this collection rated, over `Image` aliased `alias`. A row
 * that carries no scan workflow was never scanned, whatever its `ingestion` says. A legacy rating
 * (seeded from a level applied before ratings were recorded) is a floor, never an approval. An
 * image held for moderator review (`needsReview`) is not rated for approval until the hold clears.
 */
export const judgeRatedSql = (alias: string, collectionId: number) => {
  const i = Prisma.raw(`"${alias}"`);
  // COALESCE: a missing key or NULL column is "not rated", never an unknown that NOT keeps out.
  return Prisma.sql`COALESCE((
    ${i}."metadata" -> ${JUDGE_RATING_METADATA_KEY}::text ->> 'collectionId' = ${collectionId}::text
    AND ${i}.ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
    AND ${i}."blockedFor" IS NULL
    AND ${i}."nsfwLevel" != ${NsfwLevel.Blocked}
    AND ${i}."scanJobs" ? 'workflowId'
    AND ${i}."needsReview" IS NULL
    AND COALESCE(${i}."metadata" -> ${JUDGE_RATING_METADATA_KEY}::text ->> 'legacy', '') != 'true'
  ), false)`;
};

const SCAN_FAILED_ERROR = 'The scan failed for this image; ask a moderator.';
const scanFailed = (ingestion: ImageIngestionStatus) =>
  ingestion === ImageIngestionStatus.Error || ingestion === ImageIngestionStatus.NotFound;

export const setCollectionItemNsfwLevel = async ({
  collectionItemId,
  nsfwLevel,
  userId,
  isModerator,
  csamReview = false,
}: SetCollectionItemNsfwLevelInput & {
  userId: number;
  isModerator?: boolean;
  csamReview?: boolean;
}) => {
  const collectionItem = await getCollectionItemById({ id: collectionItemId });

  if (!collectionItem) {
    throw throwNotFoundError('Collection item not found');
  }

  if (collectionItem.collection.type !== CollectionType.Image || !collectionItem.imageId) {
    throw throwBadRequestError(
      'NSFW Level assignment support is only available on image collections.'
    );
  }

  const metadata = (collectionItem.collection.metadata ?? {}) as CollectionMetadataSchema;

  if (!metadata?.judgesApplyBrowsingLevel) {
    throw throwBadRequestError('This collection does not support NSFW level assignment.');
  }

  if (!nsfwLevel || nsfwLevel === NsfwLevel.Blocked) throw throwBadRequestError();

  const imageId = collectionItem.imageId;
  const [image] = await dbWrite.$queryRaw<
    {
      postCollectionId: number | null;
      ingestion: ImageIngestionStatus;
      nsfwLevel: number;
      blockedFor: string | null;
      needsReview: string | null;
      scanned: boolean;
    }[]
  >`
    SELECT p."collectionId" AS "postCollectionId", i.ingestion, i."nsfwLevel", i."blockedFor",
      i."needsReview", ${hasScanWorkflowSql('i')} AS scanned
    FROM "Image" i
    LEFT JOIN "Post" p ON p.id = i."postId"
    WHERE i.id = ${imageId}
  `;

  if (!image) {
    throw throwNotFoundError('Image not found');
  }

  if (image.postCollectionId !== collectionItem.collectionId) {
    throw throwBadRequestError(
      'The image you are trying to apply an NSFW level to was not created for this collection. NSFW level assignment is only available for images created for this collection.'
    );
  }

  if (hasBlockMarker(image))
    throw throwBadRequestError('This image is blocked and cannot be rated.');
  // A rating can send the image back through the scan, whose verdict replaces a moderation hold.
  if (image.needsReview != null)
    throw throwBadRequestError('This image is waiting for moderator review.');
  if (scanFailed(image.ingestion)) throw throwBadRequestError(SCAN_FAILED_ERROR);
  // Both branches can send the image back through the scan.
  await assertMayLoosenImagesAs([imageId], { isModerator, csamReview });
  if (image.ingestion !== ImageIngestionStatus.Scanned || !image.scanned) {
    const { failed, spent } = await queueNeverScannedRescan(
      [imageId],
      Prisma.sql`p."collectionId" = ${collectionItem.collectionId}`
    );
    if (failed.length || spent.length) throw throwBadRequestError(SCAN_FAILED_ERROR);
    throw throwBadRequestError('This image is still being scanned. Try again shortly.');
  }

  // The judge may raise the scan's level, never lower it; a later scan keeps the judge's level as a
  // floor (resolveScanOutcome). The WHERE repeats the checks above for a scan or block in between.
  const raisesIntoNsfw = Prisma.sql`(${nsfwLevel}::int > "nsfwLevel" AND ${nsfwLevel}::int > ${sfwBrowsingLevelsFlag}::int)`;
  const [updated] = await dbWrite.$queryRaw<
    { nsfwLevel: number; ingestion: ImageIngestionStatus }[]
  >`
    UPDATE "Image"
    SET
      -- A raise into an NSFW level sends the image back through the scan, since its checks ran at the
      -- lower level, and keeps that level until they have run at the judge's: the rescan applies the
      -- floor. Approval waits for that verdict.
      "nsfwLevel" = CASE WHEN ${raisesIntoNsfw} THEN "nsfwLevel"
        ELSE GREATEST("nsfwLevel", ${nsfwLevel}::int) END,
      ingestion = CASE WHEN ${raisesIntoNsfw}
        THEN ${ImageIngestionStatus.Rescan}::"ImageIngestionStatus"
        ELSE ingestion
      END,
      "metadata" = COALESCE("metadata", '{}'::jsonb) || jsonb_build_object(
        ${JUDGE_RATING_METADATA_KEY}::text,
        jsonb_build_object(
          'userId', ${userId}::int,
          'nsfwLevel', ${nsfwLevel}::int,
          'collectionId', ${collectionItem.collectionId}::int,
          'ratedAt', NOW()
        )
      ),
      "updatedAt" = NOW()
    WHERE id = ${imageId}
      AND ingestion = ${ImageIngestionStatus.Scanned}::"ImageIngestionStatus"
      AND "blockedFor" IS NULL
      AND "nsfwLevel" != ${NsfwLevel.Blocked}
      AND "scanJobs" ? 'workflowId'
      AND "needsReview" IS NULL
    RETURNING "nsfwLevel", ingestion
  `;
  if (!updated)
    throw throwBadRequestError('This image changed while it was being rated. Try again.');

  logToAxiom({
    type: 'info',
    name: 'collection-judge-rating',
    userId,
    collectionId: collectionItem.collectionId,
    collectionItemId,
    imageId,
    judgeLevel: nsfwLevel,
    scanLevel: image.nsfwLevel,
    finalLevel: updated.nsfwLevel,
  });

  // `rescanning`: the judge's level applies once the rescan's checks have run at it.
  return {
    nsfwLevel: updated.nsfwLevel,
    rescanning: updated.ingestion === ImageIngestionStatus.Rescan,
  };
};

export type CollectionEntityType = 'image' | 'model' | 'post' | 'article';

/**
 * Removes an entity (image, model, post, or article) from all collections it's part of.
 * This is called when an entity is deleted or marked as ToS violation.
 *
 * @param entityType - The type of entity ('image', 'model', 'post', 'article')
 * @param entityId - The ID of the entity to remove from collections
 */
export async function removeEntityFromAllCollections(
  entityType: CollectionEntityType,
  entityId: number
) {
  // Build the where clause based on entity type
  const whereClause = {
    imageId: entityType === 'image' ? entityId : undefined,
    modelId: entityType === 'model' ? entityId : undefined,
    postId: entityType === 'post' ? entityId : undefined,
    articleId: entityType === 'article' ? entityId : undefined,
  };

  // Delete all collection items for this entity
  // If entity is not in any collections, this is a no-op (0 rows affected)
  await dbWrite.collectionItem.deleteMany({
    where: whereClause,
  });
  if (entityType === 'image') await bustContestCollectionItemsCache([entityId]);
}

const collectionItemEntityColumn = {
  image: 'imageId',
  model: 'modelId',
  post: 'postId',
  article: 'articleId',
} as const satisfies Record<CollectionEntityType, string>;

/**
 * Moderator correction of an entry's category tag. Every item must already be in the collection,
 * so a wrong id fails the whole call instead of silently tagging fewer entries than asked.
 * Only an untagged entry or one holding a category tag may change: challenges keep judging and
 * paid-review state in `tagId` with tags that are `filterableOnly` or not on the collection at all.
 */
export async function setCollectionItemsTag({
  collectionId,
  items,
  tagId,
}: {
  collectionId: number;
  items: { type: 'collectionItem' | CollectionEntityType; ids: number[] };
  tagId: number | null;
}) {
  const collection = await dbWrite.collection.findUnique({
    where: { id: collectionId },
    select: { id: true, tags: { select: { tagId: true, filterableOnly: true } } },
  });
  if (!collection) throw throwNotFoundError(`No collection with id ${collectionId}`);

  const categoryTagIds = collection.tags.filter((t) => !t.filterableOnly).map((t) => t.tagId);
  if (tagId !== null && !categoryTagIds.includes(tagId))
    throw throwBadRequestError(`Tag ${tagId} is not one of this collection's category tags`);

  const column = items.type === 'collectionItem' ? 'id' : collectionItemEntityColumn[items.type];
  const ids = [...new Set(items.ids)];
  const found = await dbWrite.collectionItem.findMany({
    where: { collectionId, [column]: { in: ids } },
    select: { id: true, imageId: true, modelId: true, postId: true, articleId: true, tagId: true },
  });
  const foundKeys = new Set(found.map((item) => item[column]));
  const missing = ids.filter((id) => !foundKeys.has(id));
  if (missing.length)
    throw throwBadRequestError(
      `Not in collection ${collectionId} (${items.type}): ${missing.join(', ')}`
    );

  const changeable = { OR: [{ tagId: null }, { tagId: { in: categoryTagIds } }] };
  const systemTagged = found.filter(
    (item) => item.tagId !== null && !categoryTagIds.includes(item.tagId)
  );
  if (systemTagged.length)
    throw throwBadRequestError(
      `Carries a system tag, not a category (collectionItem): ${systemTagged
        .map((item) => item.id)
        .join(', ')}`
    );

  const collectionItemIds = found.map((item) => item.id);
  // `changeable` again in the write: a judging run can tag an entry after the check above.
  const { count } = await dbWrite.collectionItem.updateMany({
    where: { collectionId, id: { in: collectionItemIds }, ...changeable },
    data: { tagId },
  });
  await bustContestCollectionItemsCache(found.map((item) => item.imageId));

  // The write has committed; a failed bust must not make the audit row record it as an error.
  await homeBlockCacheBust(HomeBlockType.Collection, collectionId).catch((error) =>
    logToAxiom({
      type: 'error',
      name: 'collection-set-items-tag-cache-bust',
      message: (error as Error).message,
      collectionId,
    })
  );

  return { count, collectionItemIds };
}

/**
 * A profile folder: a collection the owner files their own work into. Created only here, through
 * `upsertCollection`'s create path, so the text scan, count cache and replication guard run once.
 */
export async function createFolder({
  userId,
  isModerator,
  name,
  description,
  read,
  ownerView,
}: CreateFolderInput & { userId: number; isModerator?: boolean; ownerView: boolean }) {
  // Count-then-create under one lock per owner, so concurrent creates cannot pass the cap together.
  const created = await withDistributedLock(
    { key: `profile-folder-create:${userId}`, ttl: 30, retryDelay: 200, maxRetries: 25 },
    async () => {
      // primary: a folder created moments ago counts.
      const count = await dbWrite.collection.count({
        where: { userId, mode: CollectionMode.Folder },
      });
      if (count >= profileFolderLimits.folders)
        throw throwBadRequestError(`You can have up to ${profileFolderLimits.folders} folders`);
      return upsertCollection({
        input: {
          userId,
          isModerator,
          name,
          description,
          read,
          type: CollectionType.Model,
          asFolder: true,
          ownerView,
        },
      });
    }
  );
  if (created === null)
    throw throwConflictError('Another folder is still being created. Try again in a moment.');
  return created;
}

/** The table a collection item of `type` points at, or null for a type items cannot have. */
function collectionItemTable(type: CollectionType) {
  const tables: Partial<
    Record<CollectionType, 'Model' | 'Article' | 'Image' | 'Post' | 'Model3D'>
  > = {
    [CollectionType.Model]: 'Model',
    [CollectionType.Article]: 'Article',
    [CollectionType.Image]: 'Image',
    [CollectionType.Music]: 'Image',
    [CollectionType.Post]: 'Post',
    [CollectionType.Model3D]: 'Model3D',
  };
  return tables[type] ?? null;
}

/**
 * Removes several items of one collection (a folder's "move"), with the same checks per item as
 * `removeCollectionItem`, read in one query each instead of per item. Every item is checked
 * before anything is written, so one refused item removes none.
 */
export async function removeCollectionItems({
  itemIds,
  userId,
  collectionId,
  type,
  isModerator,
  folderAccess,
}: Omit<Parameters<typeof removeCollectionItem>[0], 'itemId' | 'permissions'> & {
  itemIds: number[];
}) {
  const permissions = await getUserCollectionPermissionsById({
    id: collectionId,
    userId,
    isModerator,
  });
  await assertFolderWriteAllowed({
    collectionIds: [collectionId],
    collections: [{ id: collectionId, mode: permissions.collectionMode, userId }],
    userId,
    access: folderAccess,
  });

  const collectionType = permissions.collectionType ?? type;
  if (!collectionType) {
    throw throwBadRequestError('Item type is required to remove an item from this collection');
  }
  const tableKey = collectionItemTable(collectionType);
  if (!tableKey) throw throwNotFoundError('Unable to determine collection type');

  const ids = [...new Set(itemIds)];
  const items = await dbRead.$queryRaw<{ id: number; userId: number }[]>`
    SELECT id, "userId" FROM "${Prisma.raw(tableKey)}" WHERE id IN (${Prisma.join(ids)})
  `;
  const ownerOf = new Map(items.map((item) => [item.id, item.userId]));
  if (ids.some((id) => !ownerOf.has(id))) throw throwNotFoundError('Item not found');

  const idColumn = Prisma.raw(`"${tableKey.toLowerCase()}Id"`);
  // primary: decides what this removal deletes.
  const rows = await dbWrite.$queryRaw<
    { id: number; itemId: number; addedById: number | null; note: string | null }[]
  >`
    SELECT id, ${idColumn} AS "itemId", "addedById", note
    FROM "CollectionItem"
    WHERE "collectionId" = ${collectionId} AND ${idColumn} IN (${Prisma.join(ids)})
  `;

  for (const id of ids) {
    const removable = canRemoveCollectionItem({
      ownsItem: ownerOf.get(id) === userId,
      rows: rows.filter((row) => row.itemId === id),
      userId,
      permissions,
      isModerator,
    });
    if (!removable)
      throw throwAuthorizationError(
        'You do not have permission to remove items from this collection.'
      );
  }

  if (rows.length) {
    // As in `removeCollectionItem`: an automatically featured row is rejected, not deleted.
    const autoFeatureUserId = await getAutoFeatureUserId();
    const isAuto = (row: (typeof rows)[number]) => isAutoFeaturedRow(row, autoFeatureUserId);
    const tombstoneIds = rows.filter(isAuto).map((row) => row.id);
    const deletableIds = rows.filter((row) => !isAuto(row)).map((row) => row.id);
    if (tombstoneIds.length)
      await dbWrite.collectionItem.updateMany({
        where: { id: { in: tombstoneIds } },
        data: {
          status: CollectionItemStatus.REJECTED,
          reviewedById: userId,
          reviewedAt: new Date(),
        },
      });
    if (deletableIds.length)
      await dbWrite.collectionItem.deleteMany({ where: { id: { in: deletableIds } } });
    if (tableKey === 'Image')
      await bustContestCollectionItemsCache([...new Set(rows.map((row) => row.itemId))]);
  }

  return { collectionId, itemId: ids[ids.length - 1], type: collectionType };
}
