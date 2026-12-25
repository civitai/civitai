import { followedFeedTreeExclusion } from '~/server/events/tree-farm/followed-feed';
import { credentialViews, ownerViewerId } from '~/server/auth/full-user-credential';
import { ilikeContains } from '~/server/utils/ilike';
import {
  deletePostRows,
  isCoverOfSong,
  type DeleteActor,
} from '@civitai/db-queries/content-deletion';
import { postsWithDeleteQueued } from '@civitai/db-queries/pending-deletes';
import {
  clearPostTakedown as clearPostTakedownRow,
  hasStandingHoldTakedown,
  takeDownPost as takeDownPostRow,
  TAKEDOWN_CLEARED_KEY,
  type PostTakedownKind,
} from '@civitai/db-queries/post-takedown';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  postUnpublishContextOf,
  PUBLISHED_POST_CONTEXT,
  type PostUnpublishContext,
} from '~/server/utils/post-unpublish-context';
import { kyselyOver } from '~/server/db/prisma-kysely';
import { Prisma } from '@prisma/client';
import {
  isClearOfReviewHold,
  isServableLevelOrOwnUnrated,
  notHeldForReviewWhere,
  scanFailureKind,
  type ScanFailureKind,
  servableLevelOrOwnUnratedWhere,
  servableView,
} from '~/server/common/image-visibility';
import {
  onStorySparkLost,
  onStorySparkPostsHidden,
  onStorySparkPostsRestored,
} from '~/server/events/points/hooks';
import { chunk, uniq } from 'lodash-es';
import type { SessionUser } from '~/types/session';
import type { Context } from '~/server/createContext';
import {
  canViewImageMedia,
  type MediaCredentialViewer,
} from '~/server/utils/image-media-visibility';
import * as z from 'zod';
import { env } from '~/env/server';
import {
  BlockedReason,
  NsfwLevel,
  PostSort,
  SearchIndexUpdateQueueAction,
} from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { bustContestCollectionItemsCache } from '~/server/services/contest-collection-items.cache';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import {
  readPostDetailViaKysely,
  readPostDetailViaPrisma,
} from '~/server/services/hot-reads-6.reads';
import { canViewPoiModel, postModelVisibleSql } from '~/server/utils/poi-model-visibility';
import { postDetailReader } from '~/server/services/post-detail-visibility';
import { canViewRestrictedPost } from '~/server/services/post-detail-access';
import {
  getDbWithoutLag,
  getKyselyWithoutLag,
  preventReplicationLag,
  preventReplicationLagBatch,
} from '~/server/db/db-lag-helpers';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  announceReviewsInBackground,
  syncReviewsOfMovedPosts,
  unreleasedReviewIdsOfPosts,
} from '~/server/services/resourceReview.visibility';
import {
  imageMetaCache,
  imageResourcesCache,
  modelVersionAccessCache,
  postStatCache,
  thumbnailCache,
  imageMetadataCache,
  userBasicCache,
  userImageVideoCountCaches,
  userPostCountCache,
  refreshHasReceivedReviews,
} from '~/server/redis/caches';
import type { GetByIdInput } from '~/server/schema/base.schema';
import type { ImageSchema, SetSongCoverInput } from '~/server/schema/image.schema';
import { externalMetaSchema } from '~/server/schema/image.schema';
import type { ContentDecorationCosmetic } from '~/server/selectors/cosmetic.selector';
import type { PostImageEditProps, PostImageEditSelect } from '~/server/selectors/post.selector';
import { editPostImageSelect, postSelect } from '~/server/selectors/post.selector';
import { ownerMediaAllowed } from '~/server/common/image-block-marker';
import { ownerBlockedNotice } from '~/server/utils/image-media-visibility';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { simpleTagSelect } from '~/server/selectors/tag.selector';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { newTagNames } from '~/server/services/new-tag-names';
import {
  buildPostCursorClause,
  encodePostCursor,
  getPostSortClauses,
} from '~/server/services/post-sort';
import { withSpan } from '~/server/utils/otel-helpers';
import {
  getCollectionById,
  getAvailableCollectionItemsFilterForUser,
  getUserCollectionPermissionsById,
} from '~/server/services/collection.service';
import {
  PARTICIPATION_BANNED_MESSAGE,
  isParticipationBanned,
} from '~/server/services/participation-ban';
import type { CollectionMetadataSchema } from '~/server/schema/collection.schema';
import { canReadCollectionItems } from '~/server/services/collection-item-access';
import {
  enqueueCollectionRebuild,
  getCollectionIdsForPostCascade,
} from '~/server/services/collection-media-index';
import { getCosmeticsForEntity } from '~/server/services/cosmetic.service';
import { canViewCollectionPost } from '~/server/services/post-collection-visibility';
import { scanEntityInBackground } from '~/server/services/text-scan/submit';
import {
  markPostTextVerdictStale,
  postScannedTextChanged,
} from '~/server/services/text-scan/post-text-verdict';
import {
  canViewModelVersion,
  MODEL_VERSION_NOT_FOUND,
  modelVersionVisibilitySelect,
} from '~/server/services/model-version-visibility.service';
import { readDownedVersion } from '~/server/services/model-takedown-lock';
import {
  createImage,
  createImageResources,
  deleteImages,
  deleteImagesForModelVersionCache,
  getImageMetricsObject,
  feedThumbnailFields,
  getImagesForPosts,
  imagesForModelVersionsCache,
  enqueueImageIngestion,
  queueImageSearchIndexUpdate,
  removeImageResource,
  requeueUnverifiedImages,
  deleteImagesWithOutcome,
} from '~/server/services/image.service';
import type { AssertPostOwnedBy, ImagesForModelVersions } from '~/server/services/image.service';
import { stageGenerationOutputImage } from '~/server/services/blocks/block-image-upload.service';
import {
  isBlockedBlob,
  mediaFromBlobs,
  type OrchestratorBlobLike,
} from '~/server/services/blocks/steps/output';
import {
  normalizeStepOutput,
  type StepWithOutput,
} from '~/server/services/orchestrator/step-output';
import { stepMediaType } from '~/shared/orchestrator/step-media-type';
import { Flags } from '~/shared/utils/flags';
import { hasCompleteSfwFace, imagesForFace, showsSfwFace } from '~/shared/utils/model-sfw-face';
import { bustImageDeliveryMetadataCache } from '~/server/services/image-delivery.service';
import { isPlayerSongCover, isSongsOwnCover } from '@civitai/db-queries/profile-picture-clear';
import {
  getImageIdsVisibleToViewer,
  getVisibleSongIds,
} from '~/server/services/image-visibility.service';
import { getModelIdsVisibleToViewer } from '~/server/services/model-visibility.service';
import { getWritableModel3DById } from '~/server/services/model3d.service';
import { invalidateHiddenImageMetadata } from '~/server/services/hidden-meta-invalidation.service';
import { findOrCreateTagsByName, getVotableImageTags } from '~/server/services/tag.service';
import { getTechniqueForWorkflow } from '~/server/services/technique.service';
import type { StorylinePublishContext } from '~/server/services/storyline-publish.service';
import { getToolByAlias, getToolByDomain, getToolByName } from '~/server/services/tool.service';
import type {
  getCosmeticsForUsers,
  getProfilePicturesForUsers,
} from '~/server/services/user.service';
import { bustCacheTag, queryCache } from '~/server/utils/cache-helpers';
import { bustVersionShowcasesForPosts } from '~/server/services/version-showcase.service';
import { getPeriods } from '~/server/utils/enum-helpers';
import { capPostGetInfiniteImages } from '~/server/utils/post-getinfinite-images';
import { pickClientImageColumns } from '~/server/utils/image-columns';
import { COVER_IMAGE_UNAVAILABLE_MESSAGE } from '~/server/services/image-url-ownership';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
  throwServiceUnavailableError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { heldPostTextPostIds, heldTextError } from '~/server/services/post-text-hold';
import {
  Availability,
  CollectionMode,
  CollectionType,
  EntityType,
  ImageIngestionStatus,
  JobQueueType,
  MediaType,
  ModelModifier,
  TagTarget,
  TagType,
} from '~/shared/utils/prisma/enums';
import { enqueueJobs } from '~/server/services/job-queue.service';
import { isValidAIGeneration } from '~/utils/image-utils';
import type { PreprocessFileReturnType } from '~/utils/media-preprocessors';
import { readImageUploadObjectHead } from '~/utils/s3-utils';
import type { UserWorkflow } from '~/server/services/orchestrator/remix-provenance';
import {
  readUserWorkflow,
  resolveVerifiedSourceImageIds,
  sanitizeProvenance,
  storedSourceImageIds,
} from '~/server/services/orchestrator/remix-provenance';
import {
  audioMetadataSchema,
  lyricLineSchema,
  songDetailsSchema,
  type LyricLine,
} from '~/server/schema/media.schema';
import {
  dropTitleVerdictWithoutLyrics,
  saveGeneratedTrackLyrics,
  submitTrackLyricsLanguageScan,
  submitTrackLyricsScan,
} from '~/server/services/audio-scan/track-lyrics';
import {
  claimSongTitleScans,
  submitClaimedTitleScan,
} from '~/server/services/audio-scan/song-rating';
import { alignTrackLyrics } from '~/server/services/audio-scan/lyrics-alignment';
import { queueSongSearchUpdate } from '~/server/search-index/songs-search-queue';
import {
  buildSongDetails,
  readSongConcept,
  readWorkflowLyrics,
} from '~/shared/form-graph/generation/audio/song-metadata';
import { getMetadata } from '~/utils/metadata';
import { canAddManualResources, getManualResourceLimitError } from '~/utils/manual-image-resources';
import { isDefined } from '~/utils/type-guards';
import { resolveJumpTo } from '~/shared/utils/jump-to-month';
import { CacheTTL, constants } from '../common/constants';
import type {
  AddPostTagInput,
  AddResourceToPostImageInput,
  GetPostTagsInput,
  PostCreateInput,
  PostsQueryInput,
  PostUpdateInput,
  RemovePostTagInput,
  RemoveResourceFromPostImageInput,
  ReorderPostImagesInput,
  UpdatePostCollectionTagIdInput,
  UpdatePostImageInput,
  SetSongGenreInput,
  AddSongTagInput,
  RemoveSongTagInput,
  SearchSongTagsInput,
  GeneratedOutputRef,
} from './../schema/post.schema';
import {
  attachSongTag,
  detachSongTag,
  findAttachableTag,
  hasSongTagRow,
  inSongTagTransaction,
  readSongTags,
  readSongTagsIn,
  searchSongTags,
  songTagsSql,
} from '~/server/services/tagsOnSong.service';
import type { MusicTags } from '~/server/services/audio-scan/song-music-tags';
import {
  songGenreOptions,
  songStyleTagNames,
  suggestSongGenres,
  toMusicTags,
} from '~/server/services/audio-scan/song-music-tags';
import { tagSong } from '~/server/services/song-music-tags.service';
import {
  isSongGenreTagName,
  SONG_GENRE_NOT_SUGGESTED_MESSAGE,
  SONG_GENRE_REQUIRED_MESSAGE,
  SONG_GENRES,
  SONG_TAG_LIMIT,
  SONG_TAG_LIMIT_MESSAGE,
  SONG_TAG_NOT_REMOVABLE_MESSAGE,
  SONG_TAG_UNAVAILABLE_MESSAGE,
  songGenreTagName,
  toSongGenre,
  withoutGenreTag,
} from '~/shared/constants/song-genres';
import type { SongGenre } from '~/shared/constants/song-genres';
import { outboundFetch } from '~/server/utils/fetch-timeout';
import { enforceBlockedBrowsingTags } from '~/server/services/blocked-browsing-tags.service';
import { flagImagesOnRestrictedVersions } from '~/server/services/restricted-images.service';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

type GetAllPostsRaw = {
  id: number;
  nsfwLevel: number;
  title: string | null;
  userId: number;
  publishedAt: Date | null;
  cursorId: Date | number | null;
  modelVersionId: number | null;
  collectionId: number | null;
  detail?: string | null;
  stats?: {
    commentCount: number;
    likeCount: number;
    dislikeCount: number;
    heartCount: number;
    laughCount: number;
    cryCount: number;
    collectedCount: number;
  } | null;
  cosmetic?: ContentDecorationCosmetic | null;
};
export type PostsInfiniteModel = AsyncReturnType<typeof getPostsInfinite>['items'][0];

const getPostStatsObject = async (data: { id: number }[]) => {
  try {
    return await postStatCache.fetch(data.map((d) => d.id));
  } catch (e) {
    const error = e as Error;
    logToAxiom(
      {
        type: 'error',
        name: 'Failed to getPostStats',
        message: error.message,
        stack: error.stack,
        cause: error.cause,
      },
      'civitai-prod'
    );
    return {};
  }
};

/**
 * Frontend References:
 * - limit: All consumers (pagination)
 * - cursor: All consumers (infinite scroll pagination)
 * - query: src/components/Post/post.utils.ts:27 (postQueryParamSchema) - not currently exposed in UI
 * - username: src/pages/user/[username]/posts.tsx:90, src/components/Post/post.utils.ts:33, src/components/ResourceReview/ResourceReviewDetail.tsx:46
 * - excludedImageIds: Internal use only (hidden preferences)
 * - excludedUserIds: Internal use only (hidden preferences)
 * - period: src/pages/user/[username]/posts.tsx:42,90, src/components/Post/post.utils.ts:35, src/components/Post/Infinite/PostsInfinite.tsx:22, src/components/Collections/Collection.tsx:368,383,388
 * - periodMode: Internal use only
 * - sort: src/pages/user/[username]/posts.tsx:43,90, src/components/Post/post.utils.ts:36, src/components/Post/Infinite/PostsInfinite.tsx:23, src/components/Collections/Collection.tsx:370-372,382,389, src/components/ResourceReview/ResourceReviewDetail.tsx:48
 * - user: Internal (session user from context)
 * - tags: src/components/Post/post.utils.ts:30, src/components/Post/Infinite/PostsInfinite.tsx:20, src/components/Collections/Collection.tsx:378
 * - modelVersionId: src/components/ResourceReview/ResourceReviewDetail.tsx:47, src/components/Post/post.utils.ts:32, src/components/Post/Infinite/PostsInfinite.tsx:19, src/components/Collections/Collection.tsx:377
 * - ids: src/server/services/collection.service.ts:1347 (internal server-side use only)
 * - collectionId: src/components/Post/post.utils.ts:37, src/components/Post/Infinite/PostsInfinite.tsx:24, src/components/Collections/Collection.tsx:384,390
 * - include: Internal use (cosmetics, detail)
 * - draftOnly: src/pages/user/[username]/posts.tsx:90, src/components/Post/Infinite/PostsInfinite.tsx:25, src/components/Collections/Collection.tsx:380,391
 * - followed: src/pages/user/[username]/posts.tsx:90, src/components/Post/post.utils.ts:39, src/components/Collections/Collection.tsx:381,391
 * - browsingLevel: src/components/Post/post.utils.ts:24,49,61, src/components/ResourceReview/ResourceReviewDetail.tsx:43,49
 * - pending: src/pages/user/[username]/posts.tsx:90, src/components/Post/Infinite/PostsInfinite.tsx:27
 * - excludedTagIds: src/components/Post/post.utils.ts:51-56,62 (from browsing settings addons)
 * - disablePoi: src/components/Post/post.utils.ts:63 (from browsing settings addons)
 * - disableMinor: src/components/Post/post.utils.ts:64 (from browsing settings addons)
 * - poiOnly: Mod-only filter - not exposed to frontend
 * - minorOnly: Mod-only filter - not exposed to frontend
 */
/**
 * Who may see a creator's unpublished posts: the creator themselves, or a
 * moderator viewing a SPECIFIC creator's profile.
 *
 * 🔴 `targetUser` is the authorization, not decoration. Without it a moderator
 * on the global posts feed takes the owner branch and receives every draft on
 * the site.
 *
 * ⚠️ This is STRICTER than `canRequestUnpublished` in `image.service.ts`, and
 * the divergence is real rather than an oversight: that one returns true for a
 * moderator before looking at the scope at all, so an unscoped moderator request
 * is refused here and granted there. Recorded because the two are otherwise the
 * same shape and a reader reconciling them will assume they agree. If they are
 * ever unified, this is the direction to unify towards — the images side has no
 * test for the unscoped-moderator case, so nothing there is pinning that
 * behaviour deliberately.
 *
 * Extracted so it can be tested without a database, and kept deliberately apart
 * from `isOwnerRequest`, which also gates the `tags` and `query` filters.
 * Widening that instead would silently drop tag and title filtering for
 * moderators.
 */
export function canSeePostDrafts({
  isOwnerRequest,
  isModerator,
  targetUser,
}: {
  isOwnerRequest: boolean;
  isModerator: boolean;
  targetUser?: number | null;
}) {
  return !!targetUser && (isOwnerRequest || isModerator);
}

export const getPostsInfinite = async ({
  limit,
  cursor,
  query,
  username,
  userId: profileUserId,
  excludedImageIds,
  excludedUserIds,
  period,
  periodMode,
  jumpTo,
  sort,
  user,
  tags,
  modelVersionId,
  ids,
  collectionId,
  include,
  draftOnly,
  scheduled,
  followed,
  browsingLevel,
  pending,
  excludedTagIds,
  disablePoi,
  disableMinor,
  poiOnly,
  minorOnly,
  asModerator,
  asOwner = false,
}: Omit<PostsQueryInput, 'include'> & {
  user?: SessionUser;
  include?: string[];
  /** Whether the request reads with a moderator's view; default false (`credentialViews`). */
  asModerator?: boolean;
  /** Whether the request may see the user's own drafts, Private and scheduled posts; default false. */
  asOwner?: boolean;
}) => {
  const AND = [Prisma.sql`1 = 1`];
  const cacheTags: string[] = [];
  let cacheTime = CacheTTL.xs;
  const userId = user?.id;
  // One value for every moderator branch below: a narrow-scope key is not a moderator here.
  const isModerator = asModerator === true && !!user?.isModerator;
  // A narrow-scope key is not the owner of its posts here: the post owner branches read `ownerId`.
  // Collection permissions (and the contributor read) still follow `user.id`: a scoped key keeps
  // collection ownership and membership.
  const ownerId = asOwner ? userId : undefined;
  const includeCosmetics = !!include?.includes('cosmetics');

  let targetUser: number | undefined;

  if (profileUserId) {
    targetUser = profileUserId;
    AND.push(Prisma.sql`p."userId" = ${targetUser}`);
    cacheTags.push(`posts-user:${targetUser}`);
  } else if (username) {
    const record = await dbRead.user.findFirst({ where: { username }, select: { id: true } });
    if (!record) return { items: [] };

    targetUser = record.id;
    AND.push(Prisma.sql`p."userId" = ${targetUser}`);
    cacheTags.push(`posts-user:${targetUser}`);
  }

  const isOwnerRequest = !!ownerId && targetUser === ownerId;

  if (!isOwnerRequest && !isModerator) {
    // Private and ToS-removed posts show only to their owner and moderators. The rule's owner is
    // post-detail-access.ts (`canViewRestrictedPost`); this is its raw-SQL copy.
    AND.push(Prisma.sql`p."availability" != 'Private'`);
    AND.push(Prisma.sql`p."tosViolation" = false`);
  }

  // Filter only followed users
  if (!!user && followed) {
    const followedUsers = await dbRead.user.findUnique({
      where: { id: user.id },
      select: {
        engagingUsers: {
          select: { targetUser: { select: { id: true } } },
          where: { type: 'Follow' },
        },
      },
    });

    const followedUsersIds =
      followedUsers?.engagingUsers?.map(({ targetUser }) => targetUser.id) ?? [];
    AND.push(
      Prisma.sql`p."userId" IN (${
        followedUsersIds.length > 0 ? Prisma.join(followedUsersIds) : null
      })`
    );
    const withoutTrees = followedFeedTreeExclusion(followedUsersIds, 'post');
    if (withoutTrees) AND.push(withoutTrees);
  }

  if (modelVersionId) {
    const version = await dbRead.modelVersion.findUnique({
      where: { id: modelVersionId },
      select: { model: { select: { poi: true, userId: true } } },
    });
    if (
      version &&
      !canViewPoiModel(
        version.model.poi,
        version.model.userId,
        user && { ...user, isModerator, id: ownerId ?? null }
      )
    )
      // Must stay before the cache read: this feed caches the owner's view under a stranger's statement.
      return { items: [] };

    AND.push(Prisma.sql`p."modelVersionId" = ${modelVersionId}`);
    cacheTags.push(`posts-modelVersion:${modelVersionId}`);
  }

  // Moderators and an author on their own profile skip this. The clause names no viewer, so the
  // statement stays shareable in the query cache.
  if (!modelVersionId && !isModerator && !isOwnerRequest) {
    AND.push(postModelVisibleSql('p'));
  }

  const canSeeUnpublished = canSeePostDrafts({ isOwnerRequest, isModerator, targetUser });

  let collectionJoined = false;
  let collectionJoin = Prisma.empty;
  if (!canSeeUnpublished) {
    if (scheduled && ownerId) {
      // Surface own scheduled posts alongside the public published feed. Mirrors
      // the image service carve-out (image.service.ts ~line 4060).
      AND.push(
        Prisma.sql`(p."publishedAt" <= NOW() OR (p."userId" = ${ownerId} AND p."publishedAt" > NOW()))`
      );
    } else {
      AND.push(Prisma.sql`p."publishedAt" <= NOW()`);
    }
  } else {
    if (draftOnly) {
      if (scheduled) AND.push(Prisma.sql`(p."publishedAt" IS NULL OR p."publishedAt" > NOW())`);
      else AND.push(Prisma.sql`p."publishedAt" IS NULL`);
    } else if (scheduled) AND.push(Prisma.sql`p."publishedAt" IS NOT NULL`);
    else AND.push(Prisma.sql`p."publishedAt" <= NOW() AND p."publishedAt" IS NOT NULL`);
  }

  // Still keyed on `isOwnerRequest`, NOT on `canSeeUnpublished`. This is a
  // discovery filter, not a publication one — an owner browsing their own
  // profile has never had it applied, and folding it into the publication
  // gate above would have silently dropped tag filtering for moderators, who
  // do get it today.
  if (!isOwnerRequest && !!tags?.length)
    AND.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "TagsOnPost" top
      WHERE top."postId" = p.id AND top."tagId" IN (${Prisma.join(tags)})
    )`);

  // Applies to owner requests too, unlike the tag filter. One creator's posts (a profile search)
  // match the words anywhere in the title, cheap over that one user's rows; across everyone, a prefix.
  if (query)
    AND.push(
      targetUser
        ? Prisma.sql`p.title ILIKE ${ilikeContains(query)}`
        : Prisma.sql`p.title ILIKE ${query + '%'}`
    );

  if (period !== 'AllTime') {
    const interval = period.toLowerCase();
    if (draftOnly) {
      AND.push(
        Prisma.sql`p."createdAt" >= date_trunc('day', now()) - interval '1 ${Prisma.raw(interval)}'`
      );
    } else {
      AND.push(
        Prisma.sql`p."publishedAt" >= date_trunc('day', now()) - interval '1 ${Prisma.raw(
          interval
        )}'`
      );
    }
  }

  const jump = draftOnly ? undefined : resolveJumpTo({ jumpTo, sort, userId: targetUser });
  if (jump?.direction === 'before') AND.push(Prisma.sql`p."publishedAt" < ${new Date(jump.endMs)}`);
  else if (jump?.direction === 'after')
    AND.push(Prisma.sql`p."publishedAt" >= ${new Date(jump.startMs)}`);

  // An empty level is no level asked for: read as public, as `getAllImages` does, so the posts, their
  // images and the image exclusions below are all served at the same level.
  if (!browsingLevel) browsingLevel = publicBrowsingLevelsFlag;
  if (browsingLevel) {
    if (pending && (isModerator || ownerId)) {
      if (isModerator) {
        AND.push(Prisma.sql`((p."nsfwLevel" & ${browsingLevel}) != 0 OR p."nsfwLevel" = 0)`);
      } else if (ownerId) {
        AND.push(
          Prisma.sql`((p."nsfwLevel" & ${browsingLevel}) != 0 OR (p."nsfwLevel" = 0 AND p."userId" = ${ownerId}))`
        );
      }
    } else {
      AND.push(Prisma.sql`(p."nsfwLevel" & ${browsingLevel}) != 0`);
    }
  }

  if (sort === PostSort.RecentlyAdded && !collectionId && !draftOnly) {
    throw throwBadRequestError('Recently Added sort requires a collectionId');
  }

  if (ids) AND.push(Prisma.sql`p.id IN (${Prisma.join(ids)})`);
  if (collectionId) {
    cacheTime = CacheTTL.day;

    const permissions = await getUserCollectionPermissionsById({
      userId: user?.id,
      id: collectionId,
    });

    if (!permissions.read) {
      return { items: [] };
    }
    // A folder's adds and removes show to visitors within its summary cache's TTL, so its count
    // and its posts agree.
    if (permissions.collectionMode === CollectionMode.Folder) cacheTime = CacheTTL.sm;

    const displayReviewItems = ownerId
      ? `OR (ci."status" = 'REVIEW' AND ci."addedById" = ${ownerId})`
      : '';

    // A semi-join cannot expose ci."id" to the ORDER BY. Safe to widen: CollectionItem_post_idx is
    // unique on ("collectionId", "postId"), so the join cannot multiply rows. schema.full.prisma
    // does not declare it — it lives in containers/db/docker-init/02_all_dll.sql.
    if (sort === PostSort.RecentlyAdded) {
      const { rawAND: collectionItemAND } = getAvailableCollectionItemsFilterForUser({
        permissions,
        userId: user?.id,
      });
      collectionJoined = true;
      collectionJoin = Prisma.sql`JOIN "CollectionItem" ci
        ON ci."postId" = p.id
        AND ci."collectionId" = ${collectionId}
        AND ${Prisma.join(collectionItemAND, ' AND ')}`;
    } else {
      AND.push(Prisma.sql`EXISTS (
        SELECT 1 FROM "CollectionItem" ci
        WHERE ci."collectionId" = ${collectionId}
          AND ci."postId" = p.id
          AND (ci."status" = 'ACCEPTED' ${Prisma.raw(displayReviewItems)})
      )`);
    }
  }

  if (excludedUserIds && targetUser && excludedUserIds.includes(targetUser)) {
    return { items: [] }; // No need to make the query.
  }

  if (!targetUser && excludedUserIds?.length) {
    // first, make sure these are all numbers:
    const excluded: number[] = excludedUserIds?.map(Number).filter((x) => !isNaN(x)) ?? [];
    AND.push(Prisma.sql`p."userId" NOT IN (${Prisma.raw(`${excluded.join(',')}`)})`);
  }

  // Every sort carries a p.id tiebreaker except Recently Added, whose ci."id" is already unique
  // per row through the ("collectionId", "postId") join.
  const { orderBy, primarySortProp, isDateSort, ascending, filter, singleColumnCursor } =
    getPostSortClauses({
      sort,
      draftOnly,
      collectionJoined,
    });
  if (filter) AND.push(filter);

  const cursorClause = buildPostCursorClause({
    cursor,
    primarySortProp,
    isDateSort,
    ascending,
    singleColumnCursor,
  });
  if (cursorClause) AND.push(cursorClause);

  const postsRawQuery = Prisma.sql`
    SELECT
      p.id,
      p."nsfwLevel",
      p.title,
      p."userId",
      p."publishedAt",
      p."modelVersionId",
      p."collectionId",
      ${include?.includes('detail') ? Prisma.sql`p."detail",` : Prisma.sql``}
      ${Prisma.raw(primarySortProp)} "cursorId"
    FROM "Post" p
    ${collectionJoin}
    WHERE ${Prisma.join(AND, ' AND ')}
    ORDER BY ${Prisma.raw(orderBy)}
    LIMIT ${limit + 1}`;

  if (
    query ||
    isOwnerRequest ||
    (!!user && followed) ||
    !env.POST_QUERY_CACHING ||
    (collectionId && !!user?.id) ||
    // The moderator draft view. Unpublished rows have never entered this cache
    // before — the only path that produced them was the owner one, which already
    // zeroes the TTL — and `posts-user:<id>` is busted nowhere in src, so a post
    // that gets published, deleted or taken down would keep showing in a
    // moderation surface for the 60s TTL. Not a leak (the statement differs from
    // a non-moderator's in both the publication and availability clauses, so the
    // hashed key cannot collide) — just the wrong freshness for the one view
    // whose job is acting on what is there right now. Costs nothing: this is not
    // a hot path.
    (canSeeUnpublished && !isOwnerRequest)
  ) {
    cacheTime = 0;
  }

  const cacheable = queryCache(dbRead, 'getPostsInfinite', 'v1');
  const postsRaw = await cacheable<GetAllPostsRaw[]>(postsRawQuery, {
    ttl: cacheTime,
    tag: cacheTags,
  });

  let nextCursor: string | undefined;
  if (postsRaw.length > limit) {
    const nextItem = postsRaw.pop();
    if (nextItem) nextCursor = encodePostCursor(nextItem, singleColumnCursor);
  }

  // Images follow the viewer's hidden tags and the browsing-settings exclusions at the request's
  // level, whatever the request sent. Resolved onto a target of its own, which names no owner, so
  // none of it is skipped; the image's own creator keeps every image, and moderators resolve to none.
  const imageRules: {
    browsingLevel?: number;
    excludedTagIds?: number[];
    disablePoi?: boolean;
    disableMinor?: boolean;
  } = { browsingLevel };
  await enforceBlockedBrowsingTags(imageRules, {
    id: user?.id,
    username: user?.username,
    isModerator,
  });
  const excludedImageTagIds = new Set([
    ...(imageRules.excludedTagIds ?? []),
    ...(excludedTagIds ?? []),
  ]);
  const showsImage = (image: {
    userId: number;
    poi?: boolean | null;
    minor?: boolean | null;
    tagIds?: number[];
  }) =>
    (!!ownerId && image.userId === ownerId) ||
    (!(imageRules.disablePoi && image.poi) &&
      !(imageRules.disableMinor && image.minor) &&
      !(image.tagIds ?? []).some((tagId) => excludedImageTagIds.has(tagId)));

  // Filter to published model versions:
  const filterByPermissionContent = !isOwnerRequest && !isModerator;
  const modelVersionIds = postsRaw.map((p) => p.modelVersionId).filter(isDefined);
  // Get user data
  const userIds = postsRaw.map((i) => i.userId);
  const [images, postStats, userData, cosmetics, modelVersions] = await withSpan(
    'post:getInfinite:parallelFetch',
    () =>
      Promise.all([
        postsRaw.length
          ? getImagesForPosts({
              postIds: postsRaw.map((x) => x.id),
              // excludedIds: excludedImageIds,
              // Images are fetched with the request's own rights: a scoped key (no `ownerId`) as
              // a signed-out viewer, so it gets no owner carve-out either.
              user: ownerId !== undefined && user ? { ...user, isModerator } : undefined,
              browsingLevel,
              pending,
              disablePoi,
              disableMinor,
              poiOnly,
              minorOnly,
            })
          : Promise.resolve([]),
        postsRaw.length > 0
          ? getPostStatsObject(postsRaw)
          : Promise.resolve({} as ReturnType<typeof getPostStatsObject>),
        userBasicCache.fetch(userIds),
        includeCosmetics
          ? getCosmeticsForEntity({ ids: postsRaw.map((p) => p.id), entity: 'Post' })
          : Promise.resolve({} as ReturnType<typeof getCosmeticsForEntity>),
        modelVersionIds.length > 0 && filterByPermissionContent
          ? modelVersionAccessCache.fetch(modelVersionIds)
          : Promise.resolve({} as ReturnType<typeof modelVersionAccessCache.fetch>),
      ])
  );

  // Filter to collections with permissions:
  const collectionIds = postsRaw.map((p) => p.collectionId).filter(isDefined);
  const collections =
    collectionIds.length > 0 && filterByPermissionContent
      ? await dbRead.collection.findMany({
          where: { id: { in: collectionIds } },
          select: {
            id: true,
            read: true,
            contributors: user?.id
              ? { select: { userId: true, permissions: true }, where: { userId: user?.id } }
              : undefined,
          },
        })
      : [];

  return {
    nextCursor,
    items: withSpan('post:getInfinite:transform', () =>
      postsRaw
        // remove unlisted resources the user has no access to:
        .filter((p) => {
          // Allow mods and owners to view all.
          if (isModerator || (!!ownerId && p.userId === ownerId)) return true;

          // Hide posts from unpublished model versions:
          if (p.modelVersionId && modelVersions[p.modelVersionId]?.status !== 'Published') {
            return false;
          }

          // Hide posts from collections the user has no access to:
          if (p.collectionId) {
            const collection = collections.find((x) => x.id === p.collectionId);
            if (!collection) return false;

            if (!canViewCollectionPost(collection)) {
              return false;
            }
          }

          return true;
        })
        // Strip `cursorId` from each item: it's the raw sort-key value selected
        // for keyset pagination (surfaced via the page-level `nextCursor`), NOT
        // a per-item field — no consumer reads `item.cursorId`. Dropping it
        // removes one field (a superjson-typed Date/number node) PER POST.
        .map(({ userId: creatorId, cursorId: _cursorId, ...post }) => {
          const _images = images.filter((x) => x.postId === post.id && showsImage(x));
          const { username, image, deletedAt } = userData[creatorId] || {};

          return {
            ...post,
            imageCount: _images.length,
            user: {
              id: creatorId,
              username,
              image,
              deletedAt,
              cosmetics: [] as Awaited<ReturnType<typeof getCosmeticsForUsers>>[string],
              profilePicture: null as
                | Awaited<ReturnType<typeof getProfilePicturesForUsers>>[string]
                | null,
            },
            stats: postStats[post.id] ?? null,
            // Cap the images embedded per post in the browse feed. The post cards
            // render only `images[0]` (cover) + the `imageCount` field above
            // (computed from the FULL list, so the count is unaffected), but
            // `getImagesForPosts` returns the post's ENTIRE image list — a gallery
            // post can carry dozens/hundreds of rows, the dominant contributor to
            // this endpoint's ~1.6 MB payloads serialized synchronously on the
            // event loop. The cap keeps headroom for the client hidden-preferences
            // fall-through (see `post-getinfinite-images.ts`); `.slice` returns a
            // new array so nothing upstream is mutated.
            images: capPostGetInfiniteImages(_images),
            cosmetic: cosmetics[post.id] ?? null,
          };
        })
        .filter((x) => x.imageCount !== 0)
    ),
  };
};

const getPostCollectionCollectionItem = async ({
  postCollectionId,
  postId,
  imageIds,
}: {
  postCollectionId: number;
  postId: number;
  imageIds?: number[];
}) => {
  const collectionItems = await dbRead.collectionItem.findMany({
    where: {
      collectionId: postCollectionId,
      OR: [
        {
          postId,
        },
        {
          imageId: { in: imageIds },
        },
      ],
    },
    select: { tagId: true },
  });

  const [item] = collectionItems;
  if (item) {
    return item;
  }

  return null;
};

export type PostDetail = AsyncReturnType<typeof getPostDetail>;
export const getPostDetail = async ({ id, user }: GetByIdInput & { user?: SessionUser }) => {
  const kysely = await getKyselyWithoutLag('post', id);
  // The Prisma client on the same side of the lag decision, for the reads below.
  const db = kysely === (await loadKyselyDb()).kyselyWrite ? dbWrite : dbRead;
  let post = await readPostDetailViaKysely(kysely, { id, viewer: user, now: new Date() });
  // A post whose user row is gone reads `undefined` through Kysely, and Prisma throws for it.
  if (post === undefined) post = await readPostDetailViaPrisma(db, { id, viewer: user });

  if (!post) throw throwNotFoundError();
  // Private or ToS-removed: owner and moderators only, for every caller.
  if (!canViewRestrictedPost({ ...post, userId: post.user.id }, user)) throw throwNotFoundError();
  // `tosViolation` is read for the rule above only; post.get's payload is unchanged.
  const { tosViolation, ...shown } = post;

  // Only fetch the unpublish-context JOIN when the post is currently
  // unpublished (publishedAt = NULL). Public reads are the hot path and
  // don't need this — default the fields and skip the query. Note: a small
  // set of orphan rows can have `publishedAt != null` AND a `prevPublishedAt`
  // stash (future-scheduled clamp orphans documented in the
  // clamp-publishedat-bumps endpoint); we deliberately don't surface
  // restore-only state for those — they're cleaned out-of-band.
  // Pass the same `db` client used above so the stash JOIN shares
  // `getDbWithoutLag`'s primary-routing right after an unpublish/republish.
  const unpublishContext: PostUnpublishContext = post.publishedAt
    ? PUBLISHED_POST_CONTEXT
    : await getPostUnpublishContext({ id, db, viewerIsModerator: !!user?.isModerator });

  return {
    ...shown,
    detail: shown.detail,
    tags: shown.tags.flatMap((x) => x.tag),
    ...unpublishContext,
  };
};

export type PostDetailEditable = AsyncReturnType<typeof getPostEditDetail>;
export type PostEditImageDetail = PostDetailEditable['images'][number] & { index: number };
export type PostEditTextDetail = PostDetailEditable['texts'][number];
export type ResourceHelper = PostEditImageDetail['resourceHelper'][number];

type PostEditInput = GetByIdInput & {
  user: SessionUser;
  /** `requestServableLevels(ctx)`: the editor takes no level, so the domain cap is applied here. */
  servableLevels: number;
  /** The request carries the owner's view (`credentialViews`): the user's own held images show. */
  ownerSeesHeld?: boolean;
  /** `actsAsModerator(ctx)`: a moderator on a scoped key gets the owner's view of blocked media. */
  asModerator?: boolean;
};

export const getPostEditDetail = async ({
  id,
  user,
  servableLevels,
  ownerSeesHeld,
  asModerator,
}: PostEditInput & {
  /**
   * The request carries the owner's view (`credentialViews().asOwner`): without it a non-moderator
   * is refused; with it the user's own held images show.
   */
  ownerSeesHeld: boolean;
}) => {
  const post = await getPostDetail({
    id,
    user: postDetailReader(user, { asOwner: ownerSeesHeld, asModerator: !!user.isModerator }),
  });
  if (!user.isModerator && !(ownerSeesHeld && post.user.id === user.id))
    throw throwAuthorizationError();
  const editInput = { id, user, servableLevels, ownerSeesHeld, asModerator };
  const [editImages, texts, aboveCapImageCount] = await Promise.all([
    getPostEditImages(editInput),
    getPostEditTexts(id),
    countPostEditImagesAboveCap(editInput),
  ]);
  const images = await withReactionCounts(editImages, post.publishedAt);

  let collectionTagId: null | number = null;
  let collectionItemExists = false;
  if (post.collectionId) {
    // get tag Id for the first item
    const collectionItem = await getPostCollectionCollectionItem({
      postCollectionId: post.collectionId,
      postId: post.id,
      imageIds: images.map((x) => x.id),
    });

    collectionTagId = collectionItem?.tagId ?? null;
    collectionItemExists = !!collectionItem;
  }

  const model = await getPostModel({ modelVersionId: post.modelVersionId });

  // `parentModelId` from getPostDetail is only resolved for an unpublished post; the editor's
  // "View Model" link needs it whatever the post's state.
  return {
    ...post,
    parentModelId: model?.id ?? null,
    parentModelName: model?.name ?? null,
    collectionTagId,
    images,
    texts,
    collectionItemExists,
    ownModelId: model?.userId === post.user.id ? model.id : null,
    aboveCapImageCount,
  };
};

/**
 * Reaction totals for the editor's image cards. Edit-load only: uploads share
 * `combinePostEditImageData` and must not pay a metrics read. Published posts only; an image the
 * read could not resolve gets no count (absent, not 0).
 */
export async function withReactionCounts<T extends { id: number }>(
  images: T[],
  publishedAt: Date | null
): Promise<(T & { reactionCount?: number })[]> {
  if (!publishedAt || publishedAt > new Date() || !images.length) return images;
  const metrics = await getImageMetricsObject(images);
  return images.map((image) => {
    const m = metrics[image.id];
    if (!m) return image;
    const { reactionLike, reactionHeart, reactionLaugh, reactionCry } = m;
    if ([reactionLike, reactionHeart, reactionLaugh, reactionCry].every((n) => n == null))
      return image;
    return {
      ...image,
      reactionCount:
        (reactionLike ?? 0) + (reactionHeart ?? 0) + (reactionLaugh ?? 0) + (reactionCry ?? 0),
    };
  });
}

async function getPostModel({
  modelVersionId,
  db = dbRead,
}: {
  modelVersionId: number | null;
  db?: typeof dbRead | typeof dbWrite;
}) {
  if (!modelVersionId) return null;
  const version = await db.modelVersion.findUnique({
    where: { id: modelVersionId },
    select: { model: { select: { id: true, name: true, userId: true } } },
  });
  return version?.model ?? null;
}

async function getPostUnpublishContext({
  id,
  db = dbRead,
  viewerIsModerator,
}: {
  id: number;
  db?: typeof dbRead | typeof dbWrite;
  viewerIsModerator: boolean;
}): Promise<PostUnpublishContext> {
  const rows = await db.$queryRaw<
    {
      metadata: Record<string, unknown> | null;
      modelId: number | null;
    }[]
  >`
    SELECT
      p.metadata                AS "metadata",
      mv."modelId"              AS "modelId"
    FROM "Post" p
    LEFT JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
    WHERE p.id = ${id}
  `;

  const row = rows[0];
  const queued = await postsWithDeleteQueued(kyselyOver(db), [id]);
  return postUnpublishContextOf(
    (row?.metadata ?? {}) as Record<string, unknown>,
    row?.modelId ?? null,
    queued.has(id),
    viewerIsModerator
  );
}

/** Each song's stored lyric lines, in one read for all of them. */
async function getSongLyricLines(
  images: { id: number; type: MediaType }[],
  db: typeof dbRead | typeof dbWrite
) {
  const songIds = images.filter((x) => x.type === MediaType.audio).map((x) => x.id);
  if (!songIds.length) return new Map<number, LyricLine[]>();
  const rows = await db.trackLyrics.findMany({
    where: { imageId: { in: songIds } },
    select: { imageId: true, lines: true },
  });
  return new Map(
    rows.flatMap(({ imageId, lines }) => {
      const parsed = lyricLineSchema.array().safeParse(lines);
      return parsed.success ? [[imageId, parsed.data] as const] : [];
    })
  );
}

const songCoverSelect = {
  id: true,
  url: true,
  ingestion: true,
  nsfwLevel: true,
  blockedFor: true,
} satisfies Prisma.ImageSelect;
export type SongCover = Prisma.ImageGetPayload<{ select: typeof songCoverSelect }>;

/** The reads a song's cover and genre take, on either client. */
type SongTrackDb = {
  track: Pick<typeof dbRead.track, 'findMany'>;
  image: Pick<typeof dbRead.image, 'findMany'>;
};

/** Each song's `Track` row: its cover link and genre. A song without one has neither. */
async function readSongTracks(songIds: number[], db: SongTrackDb) {
  if (!songIds.length) return new Map<number, SongTrack>();
  const rows = await db.track.findMany({
    where: { imageId: { in: songIds } },
    select: { imageId: true, coverImageId: true, genre: true },
  });
  return new Map(rows.map(({ imageId, ...track }) => [imageId, track]));
}
type SongTrack = { coverImageId: number | null; genre?: string | null };

/**
 * Each song's cover, in one read for all of them: the fields `coverSelect` names (by default its
 * scan state, for the editor). The link is the song's `Track.coverImageId`.
 */
export async function getSongCovers<S extends Prisma.ImageSelect = typeof songCoverSelect>(
  images: { id: number; type: MediaType; track?: SongTrack | null }[],
  db: SongTrackDb,
  coverSelect: S = songCoverSelect as unknown as S
) {
  type Cover = Prisma.ImageGetPayload<{ select: S }>;
  const links = images.flatMap((image) => {
    const coverId = image.track?.coverImageId;
    return image.type === MediaType.audio && coverId != null ? [{ songId: image.id, coverId }] : [];
  });
  if (!links.length) return new Map<number, Cover>();
  // The songs come back too, for their owner: a cover must be theirs. Typed as the plain select so
  // the generic `S` does not reach `findMany`'s inference.
  const select: Prisma.ImageSelect = {
    ...coverSelect,
    id: true,
    userId: true,
    postId: true,
  };
  const rows = (await db.image.findMany({
    where: { id: { in: links.flatMap(({ songId, coverId }) => [songId, coverId]) } },
    select,
  })) as unknown as ({
    id: number;
    userId: number;
    postId: number | null;
  } & Record<string, unknown>)[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    links.flatMap(({ songId, coverId }) => {
      const song = byId.get(songId);
      const cover = byId.get(coverId);
      if (!song || !cover || !isSongsOwnCover(cover, song)) return [];
      const shown = Object.fromEntries(Object.keys(coverSelect).map((key) => [key, cover[key]]));
      return [[songId, shown as Cover] as const];
    })
  );
}

const playerCoverSelect = {
  id: true,
  url: true,
  hash: true,
  nsfwLevel: true,
  ingestion: true,
  blockedFor: true,
  needsReview: true,
  acceptableMinor: true,
  userId: true,
} satisfies Prisma.ImageSelect;

export type PlayerSongCover = {
  songId: number;
  id: number;
  url: string;
  hash: string | null;
  nsfwLevel: number;
};

/**
 * The covers the global player may show for `ids`: only for songs the requester can already open
 * by id, and only a cover that is the song's own, scanned, not blocked, not held for review, not
 * flagged as showing a minor, and inside the request's domain browsing level. The owner gets the
 * same rule except the domain level; the editor is where pending or blocked covers show.
 */
export async function getSongCoversForPlayer({
  ids,
  ctx,
}: {
  ids: number[];
  ctx: MediaCredentialViewer;
}): Promise<PlayerSongCover[]> {
  const { user } = ctx;
  const visible = await getVisibleSongIds({
    ids,
    viewer: { user, ownerView: credentialViews(ctx).asOwner },
  });
  if (!visible.size) return [];
  const songs = await dbRead.image.findMany({
    where: { id: { in: [...visible] } },
    select: { id: true, type: true, track: { select: { coverImageId: true } } },
  });
  const covers = await getSongCovers(songs, dbRead, playerCoverSelect);
  return [...covers].flatMap(([songId, cover]) =>
    // The rule the moderator's song card reads too; the browsing level is the public player's own.
    isPlayerSongCover(cover) &&
    canViewImageMedia(ctx, { nsfwLevel: cover.nsfwLevel, user: { id: cover.userId } })
      ? [{ songId, id: cover.id, url: cover.url, hash: cover.hash, nsfwLevel: cover.nsfwLevel }]
      : []
  );
}

async function combinePostEditImageData(
  images: PostImageEditSelect[],
  user: SessionUser,
  asModerator: boolean,
  db: typeof dbRead | typeof dbWrite = dbRead
) {
  const imageIds = images.map((x) => x.id);
  const _images = images as PostImageEditProps[];
  const tags = await getVotableImageTags({ ids: imageIds, user });
  const thumbnails = await thumbnailCache.fetch(imageIds);
  const lyrics = await getSongLyricLines(images, db);
  const tracks = await readSongTracks(
    images.filter((x) => x.type === MediaType.audio).map((x) => x.id),
    db
  );
  const covers = await getSongCovers(
    images.map((x) => ({ id: x.id, type: x.type, track: tracks.get(x.id) })),
    db
  );
  const songTags = await readSongTags(
    images.filter((x) => x.type === MediaType.audio).map((x) => x.id),
    db
  );
  const scanFailures = await getScanFailureKinds(
    images.filter((x) => x.ingestion === ImageIngestionStatus.Error).map((x) => x.id),
    db
  );

  return _images
    .map((image) => {
      const viewed = imageForViewer(image, asModerator);
      const cover = covers.get(image.id);
      const row = {
        ...viewed,
        /** A song's genre (`Track.genre`); null until one is picked, and for any other media. */
        genre: toSongGenre(tracks.get(image.id)?.genre) ?? null,
        metadata: viewed.metadata as PreprocessFileReturnType['metadata'],
        tags: tags.filter((x) => x.imageId === image.id),
        tools: image.tools.map(({ notes, tool }) => ({ ...tool, notes })),
        techniques: image.techniques.map(({ notes, technique }) => ({ ...technique, notes })),
        // The editor's viewer is the post's owner or a moderator; a blocked thumbnail follows the feed's rule.
        thumbnailUrl: (feedThumbnailFields(thumbnails[image.id], image.nsfwLevel, user.id, {
          ownerId: user.id,
          isModerator: asModerator,
        }).thumbnailUrl ?? null) as string | null,
        lyrics: lyrics.get(image.id) ?? null,
        cover: cover ? imageForViewer(cover, asModerator) : null,
        /** A song's own tags, its genre's tag left out. */
        songTags: withoutGenreTag(
          songTags.get(image.id) ?? [],
          toSongGenre(tracks.get(image.id)?.genre)
        ),
        ...(scanFailures.has(image.id) && { scanFailure: scanFailures.get(image.id) }),
      };
      if (asModerator || ownerMediaAllowed(image)) return row;
      return { ...ownerBlockedNotice(row), thumbnailUrl: null };
    })
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0) || a.id - b.id);
}

/** What the editor tells the owner about each failed scan, without sending `scanJobs`. */
async function getScanFailureKinds(imageIds: number[], db: typeof dbRead | typeof dbWrite) {
  if (!imageIds.length) return new Map<number, ScanFailureKind>();
  const rows = await db.image.findMany({
    where: { id: { in: imageIds } },
    select: { id: true, scanJobs: true },
  });
  return new Map(rows.map((row) => [row.id, scanFailureKind(row.scanJobs)]));
}

export type PostImageEditable = AsyncReturnType<typeof getPostEditImages>[number];
/**
 * The post's storyline text items for its editor, whatever the `storylineText` flag: the editor
 * places new items by index among them, so it needs every row the author has.
 */
async function getPostEditTexts(postId: number) {
  const db = await getDbWithoutLag('postImages', postId);
  return db.postText.findMany({
    where: { postId },
    select: { id: true, index: true, content: true },
    orderBy: [{ index: 'asc' }, { id: 'asc' }],
  });
}

const postEditHoldsWhere = ({ user, ownerSeesHeld = false, asModerator = false }: PostEditInput) =>
  notHeldForReviewWhere(ownerSeesHeld ? user.id : undefined, {
    moderatorHoldsVisible: asModerator,
  });

export const getPostEditImages = async (input: PostEditInput) => {
  const { id, user, servableLevels, asModerator = false } = input;
  const db = await getDbWithoutLag('postImages', id);
  const images = await db.image.findMany({
    where: {
      postId: id,
      AND: [postEditHoldsWhere(input), servableLevelOrOwnUnratedWhere(servableLevels, user.id)],
    },
    select: editPostImageSelect,
  });
  return combinePostEditImageData(images, user, asModerator, db);
};

/**
 * The post's images `getPostEditImages` leaves out for the request's level cap alone, so the
 * editor can say they exist (an owner's R upload on civitai.com) rather than drop them silently.
 */
export const countPostEditImagesAboveCap = async (input: PostEditInput) => {
  const { id, user, servableLevels } = input;
  // Not just a shortcut: Prisma drops `NOT: {}`, so an uncapped count would be every image.
  if (servableLevels === allBrowsingLevelsFlag) return 0;
  const db = await getDbWithoutLag('postImages', id);
  return db.image.count({
    where: {
      postId: id,
      AND: [
        postEditHoldsWhere(input),
        { NOT: servableLevelOrOwnUnratedWhere(servableLevels, user.id) },
      ],
    },
  });
};

export const createPost = async ({
  userId,
  isModerator,
  tag,
  tags,
  ...data
}: PostCreateInput & {
  userId: number;
  isModerator?: boolean;
  metadata?: Prisma.InputJsonObject;
}): Promise<PostDetailEditable> => {
  await throwOnBlockedUserContent([data.title, data.detail], { surface: 'post' });

  let availability: Availability = Availability.Public;
  let guardedVersionId: number | undefined;

  if (data.modelVersionId) {
    const modelVersion = await dbWrite.modelVersion.findUnique({
      where: { id: data.modelVersionId },
      select: modelVersionVisibilitySelect,
    });
    if (!modelVersion || !(await canViewModelVersion(modelVersion, { id: userId, isModerator })))
      throw throwNotFoundError(MODEL_VERSION_NOT_FOUND);
    // After the visibility check, so a version the caller cannot see stays not-found. Only the
    // model's owner can see a taken-down version, so only their publish is checked.
    if (data.publishedAt && !isModerator && modelVersion.model.userId === userId)
      guardedVersionId = data.modelVersionId;

    availability = modelVersion.model.availability;
  }

  const tagsToAdd: number[] = [];
  if (tags && tags.length > 0) {
    const tagObj = await findOrCreateTagsByName(tags);
    Object.values(tagObj).forEach((t) => {
      if (t !== undefined) tagsToAdd.push(t);
    });
  }
  if (tag) {
    tagsToAdd.push(tag);
  }
  const tagData = tagsToAdd.map((t) => ({ tagId: t }));

  // Anyone can post to a 3D model they can reach (mirrors Models); its owner also to their draft.
  if (data.model3dId) await getWritableModel3DById(data.model3dId, { userId, isModerator });

  const { storylineId, parentChapterId, ...postData } = data;
  const insertPost = (db: Prisma.TransactionClient | typeof dbWrite) =>
    db.post.create({
      data: {
        ...postData,
        availability,
        userId,
        tags: tagsToAdd.length > 0 ? { create: tagData } : undefined,
      },
      select: postSelect,
    });
  const linksStoryline = !!storylineId || !!parentChapterId;
  // The chapter is written when the post is published, from the editor; a post created published
  // would skip that step and leave the link pending.
  if (linksStoryline && postData.publishedAt)
    throw throwBadRequestError('A storyline chapter is published from the post editor');
  // Imported on use: the storyline layer imports this module, through report.service.
  const { linkPendingChapter } = linksStoryline
    ? await import('~/server/services/storyline.service')
    : { linkPendingChapter: undefined };
  const post =
    linkPendingChapter || guardedVersionId
      ? await dbWrite.$transaction(async (tx) => {
          if (guardedVersionId && (await readDownedVersion(tx, guardedVersionId, 'share')))
            throw throwBadRequestError(TAKEN_DOWN_PUBLISH_ERROR);
          const created = await insertPost(tx);
          if (linkPendingChapter)
            await linkPendingChapter(tx, {
              postId: created.id,
              userId,
              storylineId,
              parentChapterId,
            });
          return created;
        })
      : await insertPost(dbWrite);

  await preventReplicationLag('post', post.id);
  await userPostCountCache.refresh(userId);
  if ((data.title || data.detail) && post.publishedAt)
    scanEntityInBackground({ entityType: 'Post', entityId: post.id });

  let collectionTagId: null | number = null;
  let collectionItemExists = false;
  if (post.collectionId) {
    // get tag Id for the first item
    const collectionItem = await getPostCollectionCollectionItem({
      postCollectionId: post.collectionId,
      postId: post.id,
      imageIds: [],
    });

    collectionTagId = collectionItem?.tagId ?? null;
    collectionItemExists = !!collectionItem;
  }

  const model = await getPostModel({
    modelVersionId: data.modelVersionId ?? null,
    db: dbWrite,
  });

  return {
    ...post,
    collectionTagId,
    tags: post.tags.flatMap((x) => x.tag),
    images: [] as PostImageEditable[],
    texts: [] as PostDetailEditable['texts'],
    collectionItemExists,
    // A fresh post has never been unpublished — supply the
    // PostUnpublishContext defaults so the type matches getPostEditDetail
    // (which carries these via the getPostDetail spread).
    ...PUBLISHED_POST_CONTEXT,
    parentModelId: model?.id ?? null,
    parentModelName: model?.name ?? null,
    ownModelId: model?.userId === userId ? model.id : null,
    aboveCapImageCount: 0,
  };
};

/** Whether a post on this version (a SQL expression) sits on one a moderator took down. */
const onDownedVersionSql = (modelVersionId: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId"
  WHERE mv.id = ${modelVersionId}
    AND (mv.status::text IN (${Prisma.join(constants.modPublishOnlyStatuses)})
      OR m.status::text IN (${Prisma.join(constants.modPublishOnlyStatuses)}))
)`;

export const TAKEN_DOWN_PUBLISH_ERROR =
  "This post can't be published: its model or model version has been taken down.";

export const SONG_NOT_GENERATED_MESSAGE =
  'Only songs made with the Civitai generator can be posted.';
export const SONG_UNVERIFIED_MESSAGE =
  "We couldn't verify this song's generation. Please try again.";
export const SONG_UNREADABLE_MESSAGE =
  "We couldn't read this song's length, so it can't be posted.";
export const SONG_NOT_AN_OUTPUT_MESSAGE =
  "This song isn't available from its generation any more, so it can't be posted.";

export const SONG_ON_SCHEDULED_POST_MESSAGE =
  'This post is scheduled. Unschedule it to add a song, then pick its genre and schedule it again.';

/**
 * Refuses publishing or scheduling a post while any of its songs has no genre. A post already
 * public is left alone: its publish write is a no-op, and songs posted before genres existed must
 * not lock its other edits.
 */
async function assertSongsHaveGenres(postId: number) {
  // primary: guards the publish write
  const songs = await dbWrite.image.findMany({
    where: { postId, type: MediaType.audio },
    select: { track: { select: { genre: true } } },
  });
  if (!songs?.some((song) => !toSongGenre(song.track?.genre))) return;
  // primary: guards the publish write
  const post = await dbWrite.post.findUnique({
    where: { id: postId },
    select: { publishedAt: true },
  });
  if (post?.publishedAt && post.publishedAt <= new Date()) return;
  throw throwBadRequestError(SONG_GENRE_REQUIRED_MESSAGE);
}

export const POST_PUBLISH_REFUSED_ERROR = "This post can't be published right now.";

export const updatePost = async ({
  id,
  user,
  storyline,
  ...data
}: Omit<PostUpdateInput, 'expectedPrice'> & {
  user: SessionUser;
  availability?: Availability;
  /** From the publish request, for a post drafted as a storyline continuation. */
  storyline?: StorylinePublishContext;
}) => {
  await throwOnBlockedUserContent([data.title, data.detail], {
    isModerator: user.isModerator,
    surface: 'post',
  });

  // Peel off a plain-Date publishedAt so it can be routed through the
  // anti-bump guard. Other update-input shapes (null, undefined,
  // FieldUpdateOperations) flow through prisma .update() unchanged.
  // Mirrors the pattern in updateModelVersion (model-version.service.ts).
  const publishedAt = data.publishedAt instanceof Date ? data.publishedAt : undefined;
  const restData = publishedAt !== undefined ? { ...data, publishedAt: undefined } : data;
  if (publishedAt !== undefined) await assertSongsHaveGenres(id);

  // A post drafted from a storyline becomes its chapter as it is published. Checked before the
  // write, so a continuation price the contributor was not shown refuses the publish whole. With
  // no storyline request (the flag off, the post planner) an owner's draft is written by the
  // readiness pass instead, and a contributor's is left as it is.
  // Imported on use: the storyline layer imports this module, through report.service.
  const storylineLink =
    publishedAt !== undefined &&
    !!storyline &&
    (await dbWrite.storylinePendingChapter.findUnique({
      where: { postId: id },
      select: { postId: true },
    }));
  const storylinePublish =
    storylineLink && storyline
      ? await import('~/server/services/storyline-publish.service')
      : undefined;
  const storylineStep =
    storylinePublish && storyline
      ? await storylinePublish.prepareStorylinePublish({
          postId: id,
          actorId: user.id,
          context: storyline,
        })
      : undefined;

  let publishedAtWritten = false;
  let clearedUnpublishStamps: PostUnpublishStamps = {};
  const post = await dbWrite.$transaction(async (tx) => {
    const [target] =
      publishedAt !== undefined && !user.isModerator
        ? await tx.$queryRaw<{ modelVersionId: number; ownsModel: boolean }[]>`
            SELECT p."modelVersionId", m."userId" = p."userId" AS "ownsModel"
            FROM "Post" p
            JOIN "ModelVersion" mv ON mv.id = p."modelVersionId"
            JOIN "Model" m ON m.id = mv."modelId"
            WHERE p.id = ${id} AND p."userId" = ${user.id}
          `
        : [];
    // Only the owner's posts come down with a take-down, so only their publish can race one and takes
    // the lock. Taken before the post row: a take-down locks the version and then its posts, and the
    // other order deadlocks with it.
    const downed = target
      ? await readDownedVersion(tx, target.modelVersionId, target.ownsModel ? 'share' : false)
      : false;
    const textBefore =
      restData.title !== undefined || restData.detail !== undefined
        ? await tx.post.findUnique({ where: { id }, select: { title: true, detail: true } })
        : null;
    // Only a moderator's publish gets past a takedown (trg_post_a_takedown_keep_unpublished), and
    // not a standing hold's. The row lock keeps a takedown from adding one after the check.
    if (publishedAt !== undefined && user.isModerator) {
      await tx.$queryRaw`SELECT id FROM "Post" WHERE id = ${id} FOR UPDATE`;
      if (await hasStandingHoldTakedown(kyselyOver(tx), id))
        throw throwBadRequestError(POST_PUBLISH_REFUSED_ERROR);
      await tx.$queryRaw`SELECT set_config('civitai.post_takedown_republish', 'on', true)`;
    }
    const updated = await tx.post.update({
      where: { id, userId: !user.isModerator ? user.id : undefined },
      data: {
        ...restData,
        // An empty string clears the field; only an omitted one leaves it alone.
        title: restData.title === undefined ? undefined : restData.title || null,
        detail: restData.detail === undefined ? undefined : restData.detail || null,
      },
    });
    if (textBefore && postScannedTextChanged(textBefore, updated))
      await markPostTextVerdictStale(tx, id);
    if (publishedAt !== undefined) {
      // Anti-bump guard: publishedAt is immutable once a post has gone
      // public. Allowed transitions: NULL (Draft/Unpublished) -> set, or
      // future (Scheduled) -> reschedule. Republish of an already-public
      // post is a no-op for this column.
      //
      // Write-once-on-republish: if `metadata.prevPublishedAt` is set, the
      // post was previously published then unpublished via the parent
      // model/version unpublish flow. Restore the original date regardless
      // of the submitted value — owners must not be able to bump a post to
      // the top of feeds by unpublishing the parent, then picking a new
      // `publishedAt` on the post edit page. Mirrors the CASE expressions
      // used by `publishModelVersionById` (model-version.service.ts) and
      // `publishModelById` (model.service.ts) when they fan out to attached
      // posts. Strip the stash on success.
      const writtenRows = await tx.$queryRaw<{ publishedAt: Date | null }[]>`
        UPDATE "Post"
        SET
          "publishedAt" = CASE
            WHEN "metadata"->>'prevPublishedAt' IS NOT NULL
            THEN ("metadata"->>'prevPublishedAt')::timestamptz
            ELSE ${publishedAt}
          END,
          "metadata" = "metadata" - ${[...POST_UNPUBLISH_STAMPS]}::text[]
        WHERE id = ${id}
        AND ("publishedAt" IS NULL OR "publishedAt" > NOW())
        AND (${!!user.isModerator} OR NOT ${onDownedVersionSql(
        Prisma.sql`"Post"."modelVersionId"`
      )})
        RETURNING "publishedAt"
      `;
      // A moderator's take-down unpublishes the version's posts; an owner publishing one afterwards
      // would put it back up. A post already public writes nothing either, and stays the no-op it
      // always was.
      const alreadyPublic = !!updated.publishedAt && updated.publishedAt <= new Date();
      if (!writtenRows.length && downed && !alreadyPublic)
        throw throwBadRequestError(TAKEN_DOWN_PUBLISH_ERROR);
      // Reflect the actually-written timestamp (may be the stashed
      // prevPublishedAt rather than the submitted value). The controller's
      // wasPublished check (post.controller.ts: `!post?.publishedAt &&
      // updatedPost.publishedAt`) needs this to fire reward / event-engine
      // side-effects on a fresh publish. When no row matched, the guard
      // blocked the write and the original returned value remains
      // authoritative. Propagate the value faithfully — including null —
      // rather than masking malformed stash data behind a truthy check.
      if (writtenRows.length > 0) {
        // Kept for a review its delete waits on (trg_post_pending_delete_keep_unpublished).
        if (!writtenRows[0].publishedAt) throw throwBadRequestError(POST_PUBLISH_REFUSED_ERROR);
        updated.publishedAt = writtenRows[0].publishedAt;
        publishedAtWritten = true;
        // `updated` was read before the strip, so it still carries what the publish cleared.
        clearedUnpublishStamps = pickUnpublishStamps(updated.metadata);
      }
    }
    return updated;
  });

  if (clearedUnpublishStamps.takedown)
    await trackModActivity(user.id, {
      entityType: 'post',
      activity: 'republish',
      entityId: post.id,
    });
  await preventReplicationLag('post', post.id);
  if (publishedAtWritten) await preventReplicationLag('userPostedOutputs', post.userId);
  if (publishedAtWritten) await afterPostPublish({ postId: post.id, userId: post.userId });
  else await userPostCountCache.refresh(post.userId);
  // A scheduled date writes publishedAt too; the scheduled-publishing job releases those reviews.
  if (publishedAtWritten && post.publishedAt && post.publishedAt <= new Date())
    syncReviewsOfMovedPosts({
      change: 'publish',
      postIds: [post.id],
      onReviews: (reviews) => refreshHasReceivedReviews(reviews),
    });
  const textChanged = data.title !== undefined || data.detail !== undefined;
  if (publishedAtWritten || (textChanged && post.publishedAt))
    scanEntityInBackground({ entityType: 'Post', entityId: post.id });

  const storylineOutcome =
    publishedAtWritten && storylinePublish && storylineStep
      ? await storylinePublish.finishStorylinePublish(storylineStep)
      : undefined;
  // Only a publish that cleared a takedown carries them, for `revertRefusedPublish`.
  const result = Object.keys(clearedUnpublishStamps).length
    ? { ...post, clearedUnpublishStamps }
    : post;
  return storylineOutcome ? { ...result, storyline: storylineOutcome } : result;
};

/** The metadata keys a takedown writes and a successful publish clears. */
const POST_UNPUBLISH_STAMPS = [
  'unpublishedAt',
  'unpublishedBy',
  'prevPublishedAt',
  'unpublishedReason',
  'takedown',
  TAKEDOWN_CLEARED_KEY,
] as const;
export type PostUnpublishStamps = Partial<
  Record<(typeof POST_UNPUBLISH_STAMPS)[number], Prisma.JsonValue>
>;

function pickUnpublishStamps(metadata: Prisma.JsonValue): PostUnpublishStamps {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const stamps: PostUnpublishStamps = {};
  for (const key of POST_UNPUBLISH_STAMPS) if (key in metadata) stamps[key] = metadata[key];
  return stamps;
}

/**
 * Takes back a publish that its collection refused after the write: the post gets its earlier
 * `publishedAt` and the unpublish stamps the publish cleared (`updatePost`'s
 * `clearedUnpublishStamps`), so a moderator's takedown still reads as one.
 */
export async function revertRefusedPublish({
  id,
  publishedAt,
  stamps,
}: {
  id: number;
  publishedAt: Date | null;
  stamps: PostUnpublishStamps;
}) {
  const rows = await dbWrite.$queryRaw<{ id: number; userId: number }[]>`
    UPDATE "Post"
    SET
      "publishedAt" = ${publishedAt},
      "metadata" = ${
        Object.keys(stamps).length
          ? Prisma.sql`COALESCE("metadata", '{}'::jsonb) || ${JSON.stringify(stamps)}::jsonb`
          : Prisma.sql`"metadata"`
      }
    WHERE id = ${id}
    RETURNING id, "userId"
  `;
  await afterPostsUnpublish(rows.map(({ id: postId, userId }) => ({ postId, userId })));
}

/**
 * A moderator's takedown, for one source (`manual`, or a hold's `hold:<id>`): marks the post so only a
 * moderator can publish it again, unpublishing it if it is public. Drafts and posts already down are
 * marked too, so nothing their owner does later puts them up.
 */
export async function takeDownPost(args: {
  postId: number;
  key: string;
  kind: PostTakedownKind;
  moderatorId: number;
  reason: string;
}) {
  const row = await takeDownPostRow(kyselyOver(dbWrite), {
    postId: args.postId,
    key: args.key,
    kind: args.kind,
    by: args.moderatorId,
    reason: args.reason,
  });
  if (!row) return { takenDown: false };
  if (row.wasPublic) await afterPostsUnpublish([{ postId: row.id, userId: row.userId }]);
  return { takenDown: true };
}

/** Removes a takedown's entries without publishing; refused for a hold that stands. */
export async function clearPostTakedown(args: {
  postId: number;
  keys: string[];
  moderatorId: number;
}) {
  const result = await clearPostTakedownRow(kyselyOver(dbWrite), args);
  if (result.cleared)
    await trackModActivity(args.moderatorId, {
      entityType: 'post',
      activity: 'clearTakedown',
      entityId: args.postId,
    });
  return result;
}

/**
 * Everything a publish needs besides the write. The reindex is explicit because the trigger-driven
 * updatedAt bump isn't reliably picked up by metrics_images, so a new publishedAt would leave
 * sortAt/publishedAtUnix stale.
 */
export async function afterPostPublish(post: { postId: number; userId: number }) {
  await afterPostsPublish([post]);
}

export async function afterPostsPublish(posts: { postId: number; userId: number }[]) {
  if (!posts.length) return;
  void onStorySparkPostsRestored({ postIds: posts.map((post) => post.postId) });
  const userIds = uniq(posts.map((post) => post.userId));
  await userPostCountCache.refresh(userIds);
  const images = await dbWrite.image.findMany({
    where: { postId: { in: posts.map((post) => post.postId) } },
    select: { id: true },
  });
  if (images.length) {
    await queueImageSearchIndexUpdate({
      ids: images.map((i) => i.id),
      action: SearchIndexUpdateQueueAction.Update,
    });
    // A draft title the editor never committed is scanned now.
    await scanChangedSongTitles(images.map((i) => i.id));
  }
  await userImageVideoCountCaches.refresh(userIds);
}

/** Everything an unpublish needs besides the write: the images leave search, the counts drop. */
export async function afterPostsUnpublish(posts: { postId: number; userId: number }[]) {
  if (!posts.length) return;
  syncReviewsOfMovedPosts({
    change: 'unpublish',
    postIds: posts.map((post) => post.postId),
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });
  void onStorySparkPostsHidden({ postIds: posts.map((post) => post.postId) });
  const images = await dbWrite.image.findMany({
    where: { postId: { in: posts.map((post) => post.postId) } },
    select: { id: true },
  });
  if (images.length)
    await queueImageSearchIndexUpdate({
      ids: images.map((image) => image.id),
      action: SearchIndexUpdateQueueAction.Delete,
    });
  const userIds = uniq(posts.map((post) => post.userId));
  await userPostCountCache.refresh(userIds);
  await userImageVideoCountCaches.refresh(userIds);
  // Last, so a failed queue write can't skip the search delete above. The nsfw trigger fires on
  // publish only, and the version's level still counts this post's images.
  await enqueueJobs(
    posts.map((post) => ({
      entityId: post.postId,
      entityType: EntityType.Post,
      type: JobQueueType.UpdateNsfwLevel,
    }))
  );
}

export const deletePost = async ({
  id,
  isModerator,
  actor,
  viewerIsModerator = isModerator,
}: GetByIdInput & { isModerator?: boolean; actor: DeleteActor; viewerIsModerator?: boolean }) => {
  // The delete trigger on "PostText" refuses it too; this refuses it with a message.
  if ((await heldPostTextPostIds({ postIds: [id] })).length)
    throw heldTextError(viewerIsModerator, 'Text in this post');
  // Before the delete: `CollectionItem.postId` cascades and the post's images go with it, so
  // nothing can resolve this afterwards.
  const collectionsToRebuild = await getCollectionIdsForPostCascade({ postId: id });
  // Chapter 1 of a story started from an image, whose points go with it.
  const sparked = await dbWrite.storylineChapter.findFirst({
    where: { postId: id, depth: 0, storyline: { sparkImageId: { not: null } } },
    select: { storylineId: true },
  });
  // `deletable` is projected, not filtered: the skipped rows are the orphan list below.
  const images = await dbWrite.$queryRaw<
    { id: number; url: string; userId: number; deletable: boolean }[]
  >`
    SELECT i.id, i.url, i."userId", ${Prisma.raw(
      isModerator ? 'TRUE' : 'i."userId" = p."userId"'
    )} AS deletable
    FROM "Image" i
    JOIN "Post" p ON p.id = i."postId"
    WHERE i."postId" = ${id}
  `;
  // Before the delete, which nulls their `postId` and leaves them public.
  const unreleasedReviewIds = await unreleasedReviewIdsOfPosts([id]);

  // Images first, then the post: a failure in between leaves a post with fewer images, which can
  // be deleted again.
  const { deleted: deletedImages, kept: keptImages } = await deleteImagesWithOutcome(
    images.filter((image) => image.deletable).map((image) => image.id),
    { actor, moderatorDelete: !!viewerIsModerator, updatePosts: false }
  );
  const {
    deleted: [post],
    kept: keptPost,
    hidden: hiddenPost,
  } = await deletePostRows(kyselyOver(dbWrite), { ids: [id], actor });
  await afterPostsUnpublish(hiddenPost.map(({ id: postId, userId }) => ({ postId, userId }))).catch(
    (e: unknown) =>
      logToAxiom({
        type: 'error',
        name: 'post-delete-unpublish-follow-ups-failed',
        postId: id,
        error: safeError(e),
      })
  );
  // Only a moderator hears that a delete in the post was kept; a member's reply never says so.
  const deleteAfterReview = !!viewerIsModerator && (keptPost.length > 0 || keptImages.length > 0);

  // Images left behind (not this caller's to delete, or left for a child-safety case) keep their row
  // with `postId` nulled (ON DELETE SET NULL). The index sync only selects `postId IS NOT NULL`, so it
  // never revisits them — their docs must be dropped here.
  const deletedIds = new Set(deletedImages.map((image) => image.id));
  const orphanedImageIds = images.filter((image) => !deletedIds.has(image.id)).map((x) => x.id);
  const imageOwnerIds = uniq(images.map((image) => image.userId));

  // Ahead of the de-index and cache steps below, which can reject: by now the rows are gone, and
  // the snapshot read before the delete is the only record of which documents went stale.
  await enqueueCollectionRebuild({ ...collectionsToRebuild, source: 'post-delete' });
  if (sparked) void onStorySparkLost(sparked.storylineId);
  announceReviewsInBackground({
    reviewIds: unreleasedReviewIds,
    onReviews: (reviews) => refreshHasReceivedReviews(reviews),
  });

  // Orphans keep their rows, with `postId` nulled; they leave the index too.
  if (post && orphanedImageIds.length)
    await queueImageSearchIndexUpdate({
      ids: orphanedImageIds,
      action: SearchIndexUpdateQueueAction.Delete,
    });
  const deletedImageIds = [...deletedIds];

  await bustCachesForPosts(id);
  await userImageVideoCountCaches.bust(imageOwnerIds);

  if (post) return { ...post, deletedImageIds, deleteAfterReview };
  return deleteAfterReview ? { deleteAfterReview } : undefined;
};

type PostQueryResult = { id: number; name: string; isCategory: boolean }[];
export const getPostTags = async ({
  query,
  limit,
  excludedTagIds,
  nsfwLevel,
}: GetPostTagsInput & { excludedTagIds?: number[] }) => {
  const showTrending = query === undefined || query.length < 2;
  const tags = await dbRead.$queryRaw<PostQueryResult>`
    SELECT t.id,
           t.name,
           (SELECT COALESCE(
                     (SELECT MAX(pt."nsfwLevel")
                      FROM "TagsOnTags" tot
                             JOIN "Tag" pt ON tot."fromTagId" = pt.id
                      WHERE tot."toTagId" = t.id), t."nsfwLevel") "nsfwLevel") "nsfwLevel",
           t."isCategory"
    FROM "Tag" t
    LEFT JOIN "TagMetric" m ON m."tagId" = t.id AND m.timeframe = 'AllTime'
    WHERE ${
      showTrending ? Prisma.sql`t."isCategory" = true` : Prisma.sql`t.name ILIKE ${query + '%'}`
    }
            ${nsfwLevel ? Prisma.sql`AND (t."nsfwLevel" & ${nsfwLevel}) != 0` : ``}
    ORDER BY m."postCount" DESC NULLS LAST
    LIMIT ${limit}
  `;

  return !!excludedTagIds?.length ? tags.filter((x) => !excludedTagIds.includes(x.id)) : tags;
};

export const addPostTag = async ({ id: postId, name: initialName }: AddPostTagInput) => {
  const name = initialName.toLowerCase().trim();
  await throwOnBlockedUserContent(await newTagNames([name]), { surface: 'post' });
  return await dbWrite.$transaction(async (tx) => {
    const tag = await tx.tag.findUnique({
      where: { name },
      select: { id: true, target: true },
    });
    if (!tag) {
      return await tx.tag.create({
        data: {
          type: TagType.UserGenerated,
          target: [TagTarget.Post],
          name,
          tagsOnPosts: {
            create: {
              postId,
            },
          },
        },
        select: simpleTagSelect,
      });
    } else {
      // update the tag target if needed
      return await tx.tag.update({
        where: { id: tag.id },
        data: {
          target: !tag.target.includes(TagTarget.Post) ? { push: TagTarget.Post } : undefined,
          tagsOnPosts: {
            connectOrCreate: {
              where: { tagId_postId: { tagId: tag.id, postId } },
              create: { postId },
            },
          },
        },
        select: simpleTagSelect,
      });
    }
  });
};

export const removePostTag = ({ tagId, id: postId }: RemovePostTagInput) => {
  return dbWrite.tagsOnPost.delete({ where: { tagId_postId: { tagId, postId } } });
};

const log = (data: MixedObject) => {
  logToAxiom({ name: 'post-service', type: 'error', ...data });
};

const DETAIL_LIMIT = 10;

const parseExternalMetadata = async (src: string | undefined, user: number) => {
  if (!src) return;

  const srcUrl = new URL(src);
  if (!env.POST_INTENT_DETAILS_HOSTS || !env.POST_INTENT_DETAILS_HOSTS.includes(srcUrl.origin)) {
    return log({ user, message: 'This domain is not approved for external parsing.', domain: src });
  }

  let respJson;
  try {
    const response = await outboundFetch(src, { timeoutMs: 10_000 });
    respJson = await response.json();
  } catch (e) {
    return log({ user, message: 'Failure fetching JSON data from external URL.', domain: src });
  }

  const detailParse = externalMetaSchema.safeParse(respJson);
  if (!detailParse.success) {
    return log({
      user,
      message: 'Failure parsing JSON data from external URL.',
      domain: src,
      issues: z.flattenError(detailParse.error),
    });
  }

  // TODO it is possible we will eventually want to do some test of mediaUrl domain = detailsUrl domain
  //  but that can cause problems for different cdns vs apis.
  //  Another option is putting the mediaUrl into the detailsUrl structure
  //  but that can impose extra work if the partner just wants to put their name and homepage on everything
  //  and not worry about having to modify the API to include each URL

  const { data: detailData } = detailParse;

  if (!!detailData.details) {
    const detailLength = Object.keys(detailData.details).length;
    if (detailLength > DETAIL_LIMIT) {
      return log({
        user,
        message: 'Too many keys in "details" for external data.',
        domain: src,
        found: detailLength,
      });
    }
  }

  return detailData;
};

const UPLOAD_METADATA_READ_BYTES = 8 * 1024 * 1024;

// Bounds the workflow read a song post depends on: a slow orchestrator fails the post, not hangs it.
const SONG_WORKFLOW_READ_TIMEOUT_MS = 5_000;
const SONG_AUDIO_COPY_TIMEOUT_MS = 30_000;

/** The output `blobId` names, when a song step made it and it is available and unblocked. */
function readWorkflowSongOutput(steps: UserWorkflow['steps'], blobId: string) {
  for (const step of steps ?? []) {
    if (stepMediaType(step.$type) !== 'audio') continue;
    const blob = normalizeStepOutput(step as StepWithOutput).find((b) => b.id === blobId);
    if (!blob) continue;
    if (!blob.available || isBlockedBlob(blob) || !blob.url) return undefined;
    return {
      url: blob.url,
      // An ACE song with a cover comes back as a video.
      video: blob.type === 'video',
      duration: blob.type === 'audio' ? blob.duration ?? undefined : undefined,
    };
  }
  return undefined;
}

/** Copies a generation output within `ms`. Aborting stops the fetch and the store write, so a copy
 * past the budget leaves no stored bytes. */
async function stageOutputWithin(
  ms: number,
  input: Omit<Parameters<typeof stageGenerationOutputImage>[0], 'signal'>
) {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(), ms);
  return stageGenerationOutputImage({ ...input, signal: budget.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function stageSongOutput(output: NonNullable<ReturnType<typeof readWorkflowSongOutput>>) {
  return stageOutputWithin(SONG_AUDIO_COPY_TIMEOUT_MS, {
    imageUrl: output.url,
    width: null,
    height: null,
    source: 'song-post',
    ...(output.video ? { video: true } : { audio: true }),
  });
}

type PostEditImage = Awaited<ReturnType<typeof combinePostEditImageData>>[number];

/** The post's image as the editor shows it. */
async function readPostEditImage(imageId: number, user: SessionUser, asModerator: boolean) {
  // primary: the image may have been written moments ago
  const result = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: editPostImageSelect,
  });
  if (!result) return undefined;
  const [image] = await combinePostEditImageData([result], user, asModerator, dbWrite);
  return image;
}

/**
 * Adds a generated song to a post. Its audio is copied from the output it names in the caller's
 * own workflow; the post never takes song bytes from the client.
 */
export async function addPostSong({
  user,
  postId,
  generatedOutput,
  metadata,
  asModerator = false,
  ...rest
}: {
  user: SessionUser;
  postId: number;
  generatedOutput?: GeneratedOutputRef;
  /** The song's title, bpm, key and remix setting; its length and size are the copy's. */
  metadata?: Record<string, unknown>;
  index?: number;
  meta?: ImageSchema['meta'];
  modelVersionId?: number | null;
  externalDetailsUrl?: string;
  hideMeta?: boolean;
  asModerator?: boolean;
  assertPostOwnedBy?: AssertPostOwnedBy;
}): Promise<PostEditImage> {
  // primary: several callers create the post a moment before (batch scheduler, headless posts).
  const post = await dbWrite.post.findFirst({
    where: { id: postId },
    select: { userId: true, publishedAt: true },
  });
  if (!post) throw throwNotFoundError(`No post with id ${postId}`);
  if (post.userId !== user.id) throw throwAuthorizationError();
  // A scheduled post goes live by time alone, past the publish-time genre check.
  if (post.publishedAt && post.publishedAt > new Date())
    throw throwBadRequestError(SONG_ON_SCHEDULED_POST_MESSAGE);

  const refuse = (reason: string) =>
    logToAxiom({ name: 'song-post-refused', type: 'info', reason, userId: user.id });
  if (!generatedOutput) {
    refuse('missing_id');
    throw throwBadRequestError(SONG_NOT_GENERATED_MESSAGE);
  }

  // A retried add: each copy gets a new key, so the song is matched by the output it names.
  // primary: a retry can arrive before the replica has the song the first add wrote
  const existing = await dbWrite.image.findFirst({
    where: { postId, generatedOutput: { is: { blobId: generatedOutput.blobId } } },
    select: { id: true },
  });
  if (existing) {
    const image = await readPostEditImage(existing.id, user, asModerator);
    if (image) return image;
  }

  // Read with the caller's token, so someone else's workflow reads as null.
  const readStartedAt = Date.now();
  const workflow = await readUserWorkflow({
    userId: user.id,
    workflowId: generatedOutput.workflowId,
    timeoutMs: SONG_WORKFLOW_READ_TIMEOUT_MS,
  });
  if (!workflow) {
    // A null read cannot tell another user's workflow from an orchestrator failure, so both get the
    // retry message.
    if (Date.now() - readStartedAt >= SONG_WORKFLOW_READ_TIMEOUT_MS) {
      refuse('read_timeout');
      throw throwServiceUnavailableError(SONG_UNVERIFIED_MESSAGE);
    }
    refuse('read_null');
    throw throwBadRequestError(SONG_UNVERIFIED_MESSAGE);
  }
  const output = readWorkflowSongOutput(workflow.steps, generatedOutput.blobId);
  if (!output) {
    refuse('not_output');
    throw throwBadRequestError(SONG_NOT_AN_OUTPUT_MESSAGE);
  }

  // Refused before the copy, so these refusals leave no copied file behind.
  const details = songDetailsSchema.safeParse(metadata ?? {});
  if (!details.success) throw throwBadRequestError('Invalid audio metadata');
  if (details.data.title)
    await throwOnBlockedUserContent(details.data.title, {
      isModerator: user.isModerator,
      surface: 'post',
    });

  const staged = await stageSongOutput(output);
  const duration =
    ('duration' in staged.metadata ? staged.metadata.duration : undefined) ?? output.duration;
  if (!duration) {
    refuse('no_duration');
    throw throwBadRequestError(SONG_UNREADABLE_MESSAGE);
  }
  return addPostImage({
    ...rest,
    postId,
    user,
    asModerator,
    type: MediaType.audio,
    url: staged.url,
    mimeType: staged.mimeType,
    metadata: { ...details.data, size: staged.metadata.size, duration },
    serverMintedUrl: true,
    songWorkflow: workflow,
    generationWorkflowId: generatedOutput.workflowId,
    generatedOutput,
  });
}

/**
 * The song's metadata as stored, only its audio fields, and its lyrics. The lyrics come only from
 * the caller's own workflow, never the client; a server-imported song has no workflow and so no
 * lyrics. A simple-mode song's bpm and key exist only in its drafting chat step; what the
 * client sent wins for those, and for the title.
 */
function resolveAudioMetadata(metadata: unknown, workflow: UserWorkflow | null) {
  const parsed = audioMetadataSchema.safeParse(metadata);
  if (!parsed.success) throw throwBadRequestError('Invalid audio metadata');
  const { lyrics: _clientLyrics, ...audio } = parsed.data;
  if (!workflow) return { metadata: audio, lyrics: undefined };
  const { lyrics: _draftedLyrics, ...concept } = buildSongDetails(
    {},
    readSongConcept(workflow.steps)
  );
  return { metadata: { ...concept, ...audio }, lyrics: readWorkflowLyrics(workflow.steps) };
}

/** Whether an upload may stay at the index its client sent (`addPostImage`). */
export async function keepSentIndex(postId: number, index: number) {
  if (!Number.isInteger(index) || index < 0) return false;
  const [holder, hiddenEnd] = await Promise.all([
    // primary: decides the index this upload is written at
    dbWrite.image.findFirst({ where: { postId, index }, select: { id: true } }),
    // primary: decides the index this upload is written at
    dbWrite.image.aggregate({
      where: {
        postId,
        OR: [
          { NOT: notHeldForReviewWhere() },
          { nsfwLevel: { notIn: [0, NsfwLevel.PG, NsfwLevel.PG13] } },
        ],
      },
      _max: { index: true },
    }),
  ]);
  return !holder && index > (hiddenEnd?._max.index ?? -1);
}

export const addPostImage = async ({
  modelVersionId,
  meta,
  user,
  externalDetailsUrl,
  assertPostOwnedBy,
  serverMintedUrl,
  asModerator = false,
  songSource,
  songWorkflow,
  hideMeta,
  ...props
}: ImageSchema & {
  user: SessionUser;
  postId: number;
  generationWorkflowId?: string;
  generatedOutput?: GeneratedOutputRef;
  /** Shared across a request that adds several images to one post; see `createPostOwnerCheck`. */
  assertPostOwnedBy?: AssertPostOwnedBy;
  /** `url` is a key the server minted and stored itself, not one from the client. */
  serverMintedUrl?: boolean;
  /** `actsAsModerator(ctx)`, as on `getPostEditImages`. */
  asModerator?: boolean;
  /**
   * Server-only, in no input schema: a song the server imported itself, which has no generation
   * workflow. Honoured only with `serverMintedUrl`.
   */
  songSource?: 'radio-import';
  /** Server-only: the caller's workflow `addPostSong` copied this song from. */
  songWorkflow?: UserWorkflow;
  /** Create the image with Hide Prompt on. Not applied to an image the idempotency guard returns. */
  hideMeta?: boolean;
}) => {
  const allowAudio = props.type === MediaType.audio;
  // A song from a client (an editor still on the old upload flow): its upload is not used.
  if (allowAudio && !serverMintedUrl)
    return addPostSong({
      user,
      postId: props.postId,
      index: props.index,
      generatedOutput: props.generatedOutput,
      metadata: props.metadata,
      meta,
      modelVersionId,
      externalDetailsUrl,
      hideMeta,
      asModerator,
      assertPostOwnedBy,
    });

  const externalData = await parseExternalMetadata(externalDetailsUrl, user.id);
  if (externalData) {
    meta = { ...meta, external: externalData };
  }

  // If no meta was supplied (headless/MCP upload), try to extract it from the
  // image EXIF, read from storage. We only do this when meta is absent to avoid
  // overwriting caller-supplied values. Only the head of the file is read: JPEG
  // EXIF sits at the start, and the PNG text chunks generators write come before IDAT.
  if (!meta && props.url && props.type === MediaType.image) {
    try {
      const extracted = await getMetadata(
        await readImageUploadObjectHead(props.url, { maxBytes: UPLOAD_METADATA_READ_BYTES })
      );
      if (extracted && Object.keys(extracted).length > 0) meta = extracted;
    } catch {
      // Non-fatal — proceed without metadata rather than failing the upload
    }
  }

  let toolId: number | undefined;
  const { name: sourceName, homepage: sourceHomepage } = meta?.external?.source ?? {};
  if (meta && 'engine' in meta) {
    toolId = (await getToolByAlias(meta.engine as string))?.id;
    if (!toolId) {
      toolId = (await getToolByName(meta.engine as string))?.id;
    }
  } else if (sourceName || sourceHomepage) {
    if (sourceName) {
      toolId = (await getToolByName(sourceName))?.id;
    }
    if (sourceHomepage && !toolId) {
      toolId = (await getToolByDomain(sourceHomepage))?.id;
    }
  }

  let techniqueId: number | undefined;
  if (meta && 'engine' in meta) {
    // older meta has type: string, but the updated meta has process: string
    const process = (meta.process ?? meta.type ?? meta.workflow) as string | undefined;
    if (process) {
      techniqueId = (await getTechniqueForWorkflow(process))?.id;
    }
  }

  // primary: several callers create the post a moment before (batch scheduler, headless posts),
  // and the scheduled-song refusal below must not see a just-scheduled post as a draft.
  const post = await dbWrite.post.findFirst({
    where: { id: props.postId },
    select: { userId: true, publishedAt: true },
  });

  if (!post) throw throwNotFoundError(`No post with id ${props.postId}`);
  if (post.userId !== user.id) throw throwAuthorizationError();
  // A scheduled post goes live by time alone, past the publish-time genre check.
  if (props.type === MediaType.audio && post.publishedAt && post.publishedAt > new Date())
    throw throwBadRequestError(SONG_ON_SCHEDULED_POST_MESSAGE);

  // Idempotency guard: if the same (postId, url) pair was just saved — e.g. by
  // a retried mutation or a duplicated client submission — return the existing
  // record instead of creating a second one. The client generates a unique S3
  // key per upload, so a collision here means the same upload is being saved
  // twice.
  if (props.url) {
    const existing = await dbRead.image.findFirst({
      where: { postId: props.postId, url: props.url },
      select: { id: true },
    });
    if (existing) {
      const existingImage = await readPostEditImage(existing.id, user, asModerator);
      if (existingImage) return existingImage;
    }
  }

  const { generationWorkflowId, generatedOutput, ...imageProps } = props;
  if (allowAudio && !songWorkflow && songSource !== 'radio-import') {
    logToAxiom({ name: 'song-post-refused', type: 'info', reason: 'missing_id', userId: user.id });
    throw throwBadRequestError(SONG_NOT_GENERATED_MESSAGE);
  }
  const song = allowAudio ? resolveAudioMetadata(props.metadata, songWorkflow ?? null) : undefined;
  if (song?.metadata.title)
    await throwOnBlockedUserContent(song.metadata.title, {
      isModerator: user.isModerator,
      surface: 'post',
    });
  // On a post with storyline text items, a new image goes after the last item whatever index the
  // client sent. Without text, a sent index may repeat an image's the editor is not served and so
  // does not count: `keepSentIndex` decides, and otherwise the image goes last.
  const lastText = await dbWrite.postText.findFirst({
    where: { postId: props.postId },
    orderBy: { index: 'desc' },
    select: { index: true },
  });
  const sentIndex = imageProps.index;
  if (lastText || sentIndex == null || !(await keepSentIndex(props.postId, sentIndex))) {
    const imageEnd = await dbWrite.image.aggregate({
      where: { postId: props.postId },
      _max: { index: true },
    });
    imageProps.index = Math.max(lastText?.index ?? -1, imageEnd?._max.index ?? -1) + 1;
  }
  const verifiedSourceImageIds = await resolveVerifiedSourceImageIds({
    userId: user.id,
    provenance: (meta?.extra as { provenance?: unknown } | undefined)?.provenance,
    workflowId: generationWorkflowId,
    workflow: songWorkflow,
  });

  const partialResult = await createImage({
    ...imageProps,
    metadata: song?.metadata ?? imageProps.metadata,
    allowAudio,
    meta,
    hideMeta,
    verifiedSourceImageIds,
    assertPostOwnedBy,
    userId: user.id,
    toolIds: toolId ? [toolId] : undefined,
    techniqueIds: techniqueId ? [techniqueId] : undefined,
    clientUrl: serverMintedUrl ? undefined : true,
  });

  if (generatedOutput) {
    const recorded = await dbWrite.generatedImageSource
      .create({ data: { imageId: partialResult.id, ...generatedOutput } })
      .then(
        () => true,
        async (error) => {
          if (!allowAudio) {
            handleLogError(error);
            return false;
          }
          // A retry finds the song by this row; without it the add would duplicate, so the song is removed.
          await deleteImages([partialResult.id], { actor: { id: user.id } }).catch(handleLogError);
          throw error;
        }
      );
    if (recorded) await preventReplicationLag('userPostedOutputs', user.id);
  }

  // A song whose lyrics failed to save is kept without them and waits on its audio verdict alone.
  if (song?.lyrics) {
    const saved = await saveGeneratedTrackLyrics({
      imageId: partialResult.id,
      text: song.lyrics,
    }).catch(handleLogError);
    if (saved) {
      // The title the song is created with is scanned with its lyrics.
      const [claim] = await claimSongTitleScans([partialResult.id]);
      submitClaimedTitleScan(claim, () =>
        submitTrackLyricsScan({ imageId: partialResult.id })
      ).catch(handleLogError);
      submitTrackLyricsLanguageScan({ imageId: partialResult.id }).catch(handleLogError);
      // Not awaited: the recipe is slow on a cold worker.
      alignTrackLyrics({ imageId: partialResult.id, url: imageProps.url }).catch(handleLogError);
    }
  }
  if (song && songWorkflow)
    await linkGeneratedSongCover({
      songId: partialResult.id,
      userId: user.id,
      workflow: songWorkflow,
    }).catch(handleLogError);
  // Not awaited: the editor asks again while the tagger runs.
  if (song) tagAndApplySong(partialResult.id).catch(handleLogError);
  await createImageResources({ imageId: partialResult.id }).catch(handleLogError);

  const image = await readPostEditImage(partialResult.id, user, asModerator);
  if (!image) throw throwDbError(`Image not found`);

  const modelVersionIds = image.resourceHelper.map((r) => r.modelVersionId).filter(isDefined);
  // Cache Busting — parallelize independent operations
  const cacheBustPromises: Promise<void>[] = [
    bustCacheTag(`images-user:${user.id}`),
    preventReplicationLag('postImages', props.postId),
  ];
  if (modelVersionIds.length) {
    cacheBustPromises.push(
      ...modelVersionIds.map((mvId) => bustCacheTag(`images-modelVersion:${mvId}`))
    );
    cacheBustPromises.push(
      dbRead.modelVersion
        .findMany({
          where: { id: { in: modelVersionIds } },
          select: { modelId: true },
        })
        .then((mvs) => Promise.all(mvs.map((mv) => bustCacheTag(`images-model:${mv.modelId}`))))
        .then(() => undefined)
    );
  }
  cacheBustPromises.push(bustCachesForPosts(props.postId));
  await Promise.all(cacheBustPromises);

  return image;
};

export async function bustCachesForPosts(postIds: number | number[]) {
  const ids = Array.isArray(postIds) ? postIds : [postIds];
  // `Prisma.join([])` throws. deleteImages drops the Image rows before this runs and deletes the
  // S3 objects after, so throwing here on a batch of postless images strands them publicly
  // reachable with no row left to find them by.
  if (!ids.length) return;
  // Use dbWrite — bustCachesForPosts runs immediately after image/post writes
  // so the replica may not yet reflect the post.modelVersionId we need.
  // LEFT JOIN ModelVersion so Model3D-linked posts (modelVersionId = null,
  // model3dId set) aren't filtered out by the join — without this we never
  // bust `images-model3d:` and the gallery serves stale empty results until
  // CacheTTL.md (10m) expires.
  const results = await dbWrite.$queryRaw<
    {
      isShowcase: boolean | null;
      modelVersionId: number | null;
      modelId: number | null;
      model3dId: number | null;
    }[]
  >`
    SELECT m."userId" = p."userId" as "isShowcase",
           p."modelVersionId",
           mv."modelId",
           p."model3dId"
    FROM "Post" p
           LEFT JOIN "ModelVersion" mv ON mv."id" = p."modelVersionId"
           LEFT JOIN "Model" m ON m."id" = mv."modelId"
    WHERE p."id" IN (${Prisma.join(ids)})
  `;

  // Bust getAllImages model-gallery cache for ALL affected modelVersions/models —
  // not just showcase posts. Deletion/moderation paths also call this, and stale
  // gallery results for deleted/blocked images would defeat fast removal (e.g.
  // DMCA, CSAM, policy moderation). Deduplicate to avoid redundant Redis ops.
  const modelVersionIds = [
    ...new Set(results.map((x) => x.modelVersionId).filter((x): x is number => x != null)),
  ];
  const modelIds = [
    ...new Set(results.map((x) => x.modelId).filter((x): x is number => x != null)),
  ];
  const model3dIds = [
    ...new Set(results.map((x) => x.model3dId).filter((x): x is number => x != null)),
  ];
  await Promise.all([
    ...modelVersionIds.map((mvId) => bustCacheTag(`images-modelVersion:${mvId}`)),
    ...modelIds.map((mId) => bustCacheTag(`images-model:${mId}`)),
    ...model3dIds.map((mId) => bustCacheTag(`images-model3d:${mId}`)),
  ]);

  const showcaseVersionIds = results
    .filter((x) => x.isShowcase && x.modelVersionId != null)
    .map((x) => x.modelVersionId as number);
  // Before the return below, which covers only the owner showcase: a featured image is in someone
  // else's post.
  await bustVersionShowcasesForPosts(ids);
  if (!showcaseVersionIds.length) return;

  const showcaseModelIds = [
    ...new Set(
      results.filter((x) => x.isShowcase && x.modelId != null).map((x) => x.modelId as number)
    ),
  ];
  await refreshModelShowcases(showcaseVersionIds, showcaseModelIds);
}

/**
 * After every image of an account is blocked: the showcases and search documents of the models it
 * owns.
 */
export async function refreshShowcasesForUserModels(userId: number) {
  const rows = await dbWrite.$queryRaw<{ modelVersionId: number; modelId: number }[]>`
    SELECT mv.id AS "modelVersionId", m.id AS "modelId"
    FROM "Model" m
    JOIN "ModelVersion" mv ON mv."modelId" = m.id
    WHERE m."userId" = ${userId}
  `;
  if (!rows.length) return;
  await refreshModelShowcases(
    rows.map((r) => r.modelVersionId),
    uniq(rows.map((r) => r.modelId))
  );
}

const SHOWCASE_CHUNK = 500;

async function refreshModelShowcases(versionIds: number[], modelIds: number[]) {
  // A creator image that stops qualifying (deleted, blocked, unpublished) may be a mature model's
  // .com cover, which only the level computation re-checks.
  await refreshSfwFaceLevels(modelIds);

  // Flag modelVersion-lag so imagesForModelVersionsCache.lookupFn (cache-miss
  // path) routes to primary during the replication window. Then refresh
  // instead of bust — refresh actively repopulates from primary, so a
  // concurrent reader can't poison the cache with `images: []` during the
  // bust debounce window.
  for (const batch of chunk(versionIds, SHOWCASE_CHUNK)) {
    await preventReplicationLagBatch('modelVersion', batch);
    await imagesForModelVersionsCache.refresh(batch);
  }

  // The models sync re-picks a model only when `Model.updatedAt` moves, so a showcase image that
  // stops qualifying would stay in its search document. Call-site import: models.search-index
  // imports image.service, which imports this module.
  const { modelsSearchIndex } = await import('~/server/search-index/models.search-index');
  for (const batch of chunk(modelIds, SHOWCASE_CHUNK))
    await modelsSearchIndex.queueUpdate(
      batch.map((id) => ({ id, action: SearchIndexUpdateQueueAction.Update }))
    );
}

/**
 * Scans each song whose title changed since its last scan; not awaited, as at post time. A submit
 * that throws gives its claim back (`submitClaimedTitleScan`).
 */
async function scanChangedSongTitles(
  imageIds: number[],
  options?: Parameters<typeof claimSongTitleScans>[1]
) {
  for (const claim of await claimSongTitleScans(imageIds, options))
    submitClaimedTitleScan(claim, () => submitTrackLyricsScan({ imageId: claim.id })).catch(
      handleLogError
    );
}

/** Scans the changed song titles of posts put live without `afterPostsPublish`. */
export async function scanSongTitlesOfPosts(postIds: number[]) {
  if (!postIds.length) return;
  // primary: the posts were just restored
  const songs = await dbWrite.image.findMany({
    where: { postId: { in: postIds }, type: MediaType.audio },
    select: { id: true },
  });
  await scanChangedSongTitles(songs.map((song) => song.id));
}

function writeSongTitle(imageId: number, title: string) {
  return dbWrite.$executeRaw`
    UPDATE "Image"
    SET "metadata" = COALESCE("metadata", '{}'::jsonb) || jsonb_build_object('title', ${title}::text)
    WHERE id = ${imageId}
  `;
}

function clearSongTitle(imageId: number) {
  return dbWrite.$executeRaw`
    UPDATE "Image" SET "metadata" = COALESCE("metadata", '{}'::jsonb) - 'title' WHERE id = ${imageId}
  `;
}

function writeSongAllowRemix(imageId: number, allowRemix: boolean) {
  return allowRemix
    ? dbWrite.$executeRaw`
        UPDATE "Image" SET "metadata" = COALESCE("metadata", '{}'::jsonb) || '{"allowRemix": true}'::jsonb
        WHERE id = ${imageId}
      `
    : dbWrite.$executeRaw`
        UPDATE "Image" SET "metadata" = COALESCE("metadata", '{}'::jsonb) || '{"allowRemix": false}'::jsonb
        WHERE id = ${imageId}
      `;
}

/** `asModerator`: `actsAsModerator(ctx)`. */
export const updatePostImage = async (
  { title, scanTitle, allowRemix, ...image }: UpdatePostImageInput,
  { asModerator = false }: { asModerator?: boolean } = {}
) => {
  const currentImage = await dbWrite.image.findUniqueOrThrow({
    where: { id: image.id },
    select: {
      type: true,
      hideMeta: true,
      ingestion: true,
      blockedFor: true,
      nsfwLevel: true,
      meta: true,
    },
  });

  const songFieldsSent = title !== undefined || allowRemix !== undefined;
  if (songFieldsSent && currentImage.type !== MediaType.audio)
    throw throwBadRequestError('Only a song has a title and a remix setting.');
  if (title)
    await throwOnBlockedUserContent(title, {
      surface: 'post',
      entityType: 'Image',
      entityId: image.id,
    });
  // `meta` is optional on this input, and the difference matters: absent means "leave the
  // stored metadata alone" (the hide/show-prompt toggle sends only `hideMeta`), while an
  // explicit `null` means "clear it". Collapsing the two writes SQL NULL over metadata the
  // caller never touched, so the write below is skipped entirely unless the key was sent.
  const metaProvided = image.meta !== undefined;
  // The editor gives its owner this image's meta without media references (`ownerBlockedNotice`),
  // so a save from it would overwrite the stored record moderation reviews.
  if (metaProvided && !asModerator && !ownerMediaAllowed(currentImage))
    throw throwBadRequestError("You can't edit this image's details while it is under moderation.");

  // This edit replaces meta wholesale from client input, so provenance has to be
  // re-derived from the row rather than accepted: otherwise editing an image you
  // already own is a way to assert a derivation you never made.
  const meta = metaProvided
    ? sanitizeProvenance(
        image.meta as Record<string, unknown> | null | undefined,
        storedSourceImageIds(currentImage.meta)
      )
    : undefined;

  const blockedForVerification = currentImage.blockedFor === BlockedReason.AiNotVerified;
  const updatedIsVerifiable = isValidAIGeneration({
    id: image.id,
    nsfwLevel: currentImage.nsfwLevel,
    meta: image.meta,
  });

  const shouldIngest = blockedForVerification && updatedIsVerifiable;

  const [result] = await dbWrite.$transaction([
    dbWrite.image.update({
      where: { id: image.id },
      data: {
        ...image,
        id: undefined, // prevent updating the id!
        updatedAt: new Date(),
        // undefined = omit the column from the UPDATE; Prisma.JsonNull = write SQL NULL.
        meta: metaProvided
          ? meta != null
            ? (meta as Prisma.JsonObject)
            : Prisma.JsonNull
          : undefined,
        // Omitted from the UPDATE: the input never writes metadata, and the stored keys stay.
        metadata: undefined,
      },
      select: { id: true, url: true, userId: true, name: true, type: true },
    }),
    // The song keys are merged by their own UPDATEs after the one above, so a key another save
    // wrote meanwhile (the cover link) stays.
    ...(title ? [writeSongTitle(image.id, title)] : title === '' ? [clearSongTitle(image.id)] : []),
    ...(allowRemix !== undefined ? [writeSongAllowRemix(image.id, allowRemix)] : []),
  ]);
  // A cleared title leaves no text to scan on a song without lyrics.
  if (title === '') await dropTitleVerdictWithoutLyrics(image.id);
  // Whether the post is public is read in the claim, after the title write: a publish that landed
  // since this save's read claimed the old title.
  if (title !== undefined) await scanChangedSongTitles([image.id], { onlyPublished: !scanTitle });
  if (result.type === MediaType.audio && (title !== undefined || allowRemix !== undefined))
    await queueSongSearchUpdate([image.id]);
  // Blocked for missing metadata: another scan, decided on the row as it stands now.
  const requeued = shouldIngest ? await requeueUnverifiedImages([image.id]) : [];
  // Parallelize independent cache refreshes — none read what others write.
  // ingestImage stays sequential after: it does not read these caches but
  // does have ordering relative to the dbWrite.image.update above.
  const cacheRefreshPromises: Promise<unknown>[] = [
    imageMetadataCache.refresh(image.id),
    imageMetaCache.refresh(image.id),
    userPostCountCache.refresh(result.userId),
  ];
  const hideMetaChanged =
    image.hideMeta !== undefined && currentImage && currentImage.hideMeta !== image.hideMeta;
  if (hideMetaChanged && image.hideMeta) {
    cacheRefreshPromises.push(invalidateHiddenImageMetadata(result));
  } else if (hideMetaChanged) {
    // 🔴 No resize purge on un-hide: `keep=hm` retains the hidden variants, which in this direction
    // are the orphans, so the scope would be inverted. The delivery cache still needs the bust so
    // the shown state takes effect before its TTL.
    cacheRefreshPromises.push(bustImageDeliveryMetadataCache(result.url));
  }
  await Promise.all(cacheRefreshPromises);

  enqueueImageIngestion({ images: requeued, name: 'post-image-ingest', userId: result.userId });
};

/** A song's cover is its owner's own image, outside any post: only such a linked row is shown. */
export async function setSongCover({
  id,
  cover,
  user,
  asModerator,
}: SetSongCoverInput & {
  user: SessionUser;
  /** The credential's moderator view (`actsAsModerator`), which decides what the cover row shows. */
  asModerator: boolean;
}): Promise<SongCover> {
  if (cover.type !== MediaType.image || (cover.mimeType && !cover.mimeType.startsWith('image/')))
    throw throwBadRequestError('A cover must be an image.');

  // primary: guards the cover link write
  const song = await dbWrite.image.findUnique({
    where: { id },
    select: { id: true, userId: true, postId: true, type: true },
  });
  if (!song || (song.userId !== user.id && !user.isModerator)) throw throwAuthorizationError();
  if (song.type !== MediaType.audio) throw throwBadRequestError('Only a song has a cover.');

  // Deleting one row deletes its file, so a key behind any other image is refused. The song's own
  // cover row on this key is a retry whose first attempt stopped before the link.
  // primary: guards deleting a file key another image may use
  const existing = await dbWrite.image.findFirst({
    where: { url: cover.url },
    select: { id: true, userId: true, postId: true, metadata: true },
  });
  if (existing && !isCoverOfSong(existing, song))
    throw throwBadRequestError(COVER_IMAGE_UNAVAILABLE_MESSAGE);
  const coverId =
    existing?.id ??
    (
      await createImage({
        ...pickClientImageColumns(cover),
        type: MediaType.image,
        metadata: { parentId: song.id },
        userId: song.userId,
        clientUrl: { alsoIssuedTo: user.id },
      })
    ).id;

  // The song's Track row exists before the link, so the link below always has a row to lock.
  await dbWrite.$executeRaw`
    INSERT INTO "Track" ("imageId") VALUES (${song.id}) ON CONFLICT ("imageId") DO NOTHING
  `;
  // One statement, with the Track row locked, so concurrent saves each get back the cover they
  // replaced.
  const [linked] = await dbWrite.$queryRaw<{ previous: number | null }[]>`
    UPDATE "Track" t
    SET "coverImageId" = ${coverId}::int
    FROM (SELECT "imageId", "coverImageId" AS previous FROM "Track" WHERE "imageId" = ${song.id} FOR UPDATE) old
    WHERE t."imageId" = old."imageId"
    RETURNING old.previous
  `;
  const previousId = linked?.previous ?? undefined;
  if (previousId !== undefined && previousId !== coverId) {
    // primary: the link was just rewritten
    const previous = await dbWrite.image.findUnique({
      where: { id: previousId },
      select: { userId: true, postId: true, metadata: true },
    });
    if (isCoverOfSong(previous, song)) await deleteImages([previousId], { actor: { id: user.id } });
  }

  if (song.postId) await preventReplicationLag('postImages', song.postId);
  await queueSongSearchUpdate([song.id]);

  // primary: read-your-write after linking the cover
  const saved = await dbWrite.image.findUnique({ where: { id: coverId }, select: songCoverSelect });
  if (!saved) throw throwDbError('Cover not found');
  return imageForViewer(saved, asModerator);
}

// A generated cover is a nicety on a post request: past this, the song posts without it.
const GENERATED_COVER_COPY_TIMEOUT_MS = 10_000;

/**
 * The cover a song's generation made (ACE's suppressed `imageGen` step), when the orchestrator made
 * it available, did not block it, and rated it.
 */
function readWorkflowCover(steps: UserWorkflow['steps']) {
  const step = steps?.find((s) => s.$type === 'imageGen') as
    | { output?: { images?: OrchestratorBlobLike[] } | null }
    | undefined;
  const [cover] = mediaFromBlobs(step?.output?.images);
  return cover?.nsfwLevel && cover.nsfwLevel !== 'na' ? cover : undefined;
}

/**
 * The cover the creator uploaded for a song, which the handler keeps on the song step's metadata
 * (`songCoverMetadata`). It is copied like a generated one; `createImage` scans it like any upload.
 */
function readUploadedCover(steps: UserWorkflow['steps']) {
  const cover = (
    steps as
      | { metadata?: { coverImage?: { url?: unknown; width?: unknown; height?: unknown } } }[]
      | undefined
  )?.find((s) => s.metadata?.coverImage)?.metadata?.coverImage;
  if (typeof cover?.url !== 'string') return undefined;
  return {
    url: cover.url,
    width: typeof cover.width === 'number' ? cover.width : null,
    height: typeof cover.height === 'number' ? cover.height : null,
  };
}

/**
 * Copies the song's generated cover into our image store and links it as the song's cover, the
 * same row and link `setSongCover` makes. The row goes through `createImage`, so it is scanned.
 */
async function linkGeneratedSongCover({
  songId,
  userId,
  workflow,
}: {
  songId: number;
  userId: number;
  workflow: UserWorkflow;
}) {
  const blob = readWorkflowCover(workflow.steps) ?? readUploadedCover(workflow.steps);
  if (!blob) return;

  const staged = await stageOutputWithin(GENERATED_COVER_COPY_TIMEOUT_MS, {
    imageUrl: blob.url,
    width: blob.width,
    height: blob.height,
    source: 'song-generated-cover',
  });

  const cover = await createImage({
    url: staged.url,
    type: MediaType.image,
    mimeType: staged.mimeType,
    hash: staged.hash,
    width: staged.width,
    height: staged.height,
    metadata: { ...staged.metadata, parentId: songId },
    userId,
  });
  // Only a song still without a cover takes it; a row left unlinked is removed.
  const linked = await dbWrite.$executeRaw`
    INSERT INTO "Track" ("imageId", "coverImageId") VALUES (${songId}, ${cover.id})
    ON CONFLICT ("imageId") DO UPDATE SET "coverImageId" = EXCLUDED."coverImageId"
    WHERE "Track"."coverImageId" IS NULL
  `.catch((error) => {
    handleLogError(error);
    return 0;
  });
  if (!linked) await deleteImages([cover.id], { actor: { id: userId } });
}

/** The song, when the caller owns it or moderates; refuses anything else. */
async function readEditableSong(id: number, user: SessionUser) {
  // primary: guards the edit write
  const song = await dbWrite.image.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      postId: true,
      type: true,
      track: { select: { genre: true, musicTags: true } },
    },
  });
  if (!song || (song.userId !== user.id && !user.isModerator)) throw throwAuthorizationError();
  if (song.type !== MediaType.audio)
    throw throwBadRequestError('Only a song has a genre and tags.');
  return {
    id: song.id,
    postId: song.postId,
    genre: toSongGenre(song.track?.genre),
    musicTags: toMusicTags(song.track?.musicTags),
  };
}

/** The genres the user may pick: any for a moderator; for the owner, see `songGenreOptions`. */
function genreOptionsFor(
  song: { genre: SongGenre | undefined; musicTags: MusicTags | undefined },
  user: SessionUser
): SongGenre[] {
  return user.isModerator ? [...SONG_GENRES] : songGenreOptions(song.musicTags, song.genre);
}

/** The song's own tags, its genre's tag left out (the genre select shows that one). */
async function readOwnSongTags(songId: number, genre: SongGenre | undefined) {
  return withoutGenreTag((await readSongTags([songId])).get(songId) ?? [], genre);
}

/** Suggestions for a song's tag field: only tags an owner may attach. */
export async function suggestSongTags({ query }: SearchSongTagsInput) {
  return (await searchSongTags(query)).filter((tag) => !isSongGenreTagName(tag.name));
}

async function afterSongTagsChanged(song: { id: number; postId: number | null }) {
  await Promise.all([
    imageMetadataCache.refresh(song.id),
    song.postId ? preventReplicationLag('postImages', song.postId) : undefined,
    queueSongSearchUpdate([song.id]),
  ]);
}

/**
 * Stores the genre in the song's `Track` row and mirrors it as the song's image tag, so it reaches
 * the search documents like any tag. One transaction holds the genre, the new genre's tag and the
 * previous genre's tag coming off, with the Track row locked so a concurrent change waits and then
 * takes off this one's tag.
 */
export async function setSongGenre({ id, genre, user }: SetSongGenreInput & { user: SessionUser }) {
  const song = await readEditableSong(id, user);
  if (song.genre === genre) return { genre, tags: await readOwnSongTags(song.id, genre) };
  // Once tagged, the owner may only move the genre to another of the tagger's suggestions.
  if (!genreOptionsFor(song, user).includes(genre))
    throw throwBadRequestError(SONG_GENRE_NOT_SUGGESTED_MESSAGE);

  await writeSongGenre(song, genre);
  return { genre, tags: await readOwnSongTags(song.id, genre) };
}

/**
 * Sets the genre and swaps its mirror tag (see `setSongGenre`). `onlyIfUnset` leaves a genre the
 * song already has, for the tagger filling one in.
 */
async function writeSongGenre(
  song: { id: number; postId: number | null },
  genre: SongGenre,
  { onlyIfUnset = false } = {}
) {
  // The list is fixed, so a missing genre tag is created as a plain user tag (after the blocklist
  // check); a same-named tag that is not a plain label is left off the song.
  await findOrCreateTagsByName([songGenreTagName(genre)]);
  const tag = await findAttachableTag(songGenreTagName(genre));
  // Built here: nothing reads a cache or another pool while the transaction holds the Track row.
  const songTagsQuery = await songTagsSql([song.id]);

  await inSongTagTransaction(async (tx) => {
    await tx.client.query(
      `INSERT INTO "Track" ("imageId") VALUES ($1) ON CONFLICT ("imageId") DO NOTHING`,
      [song.id]
    );
    const { rows } = await tx.client.query<{ genre: string | null }>(
      `SELECT genre FROM "Track" WHERE "imageId" = $1 FOR UPDATE`,
      [song.id]
    );
    const previous = toSongGenre(rows[0]?.genre);
    if (previous === genre || (onlyIfUnset && previous)) return;
    await tx.client.query(`UPDATE "Track" SET genre = $2 WHERE "imageId" = $1`, [song.id, genre]);

    if (tag) await attachSongTag(song.id, tag.id, tx);
    if (previous) {
      const previousTag = (await readSongTagsIn(tx, songTagsQuery))
        .get(song.id)
        ?.find((t) => t.name === songGenreTagName(previous));
      if (previousTag) await detachSongTag(song.id, previousTag.id, tx);
    }
  });
  await afterSongTagsChanged(song);
}

/**
 * Applies a song's musicTagging result: stores the scores, fills in the genre with the first
 * suggestion when the song has none, and attaches the top styles as its tags while it has room.
 */
export async function applySongMusicTags(imageId: number, musicTags: MusicTags) {
  // primary: the song's own row, read for the writes below
  const song = await dbWrite.image.findUnique({
    where: { id: imageId },
    select: { id: true, postId: true, type: true },
  });
  if (!song || song.type !== MediaType.audio) return;

  const [suggested] = suggestSongGenres(musicTags);
  if (suggested) await writeSongGenre(song, suggested, { onlyIfUnset: true });
  // After the genre, so no reader sees scores on a song without one; before the tags, which are a
  // bonus: a song with scores is never tagged again.
  await dbWrite.track.upsert({
    where: { imageId },
    create: { imageId, musicTags },
    update: { musicTags },
  });

  // primary: the genre just written decides which tag is the genre's
  const track = await dbWrite.track.findUnique({ where: { imageId }, select: { genre: true } });
  const genre = toSongGenre(track?.genre);
  const names: string[] = [];
  for (const name of songStyleTagNames(musicTags)) {
    // A name the blocklist refuses is skipped, not a failed tagging.
    const created = await findOrCreateTagsByName([name]).then(
      () => true,
      () => false
    );
    if (created) names.push(name);
  }
  let tags = await readOwnSongTags(song.id, genre);
  let added = false;
  for (const name of names) {
    if (tags.length >= SONG_TAG_LIMIT) break;
    if (tags.some((t) => t.name === name)) continue;
    const tag = await findAttachableTag(name);
    if (!tag || (await hasSongTagRow(song.id, tag.id))) continue;
    await attachSongTag(song.id, tag.id);
    tags = [...tags, tag];
    added = true;
  }
  if (added) await afterSongTagsChanged(song);
}

/** Tags the song (see `tagSong`) and stores a new result. */
async function tagAndApplySong(imageId: number) {
  const tagging = await tagSong(imageId);
  if (tagging.state === 'tagged' && tagging.tags) {
    await applySongMusicTags(imageId, tagging.tags);
  }
  return tagging.state;
}

/**
 * The song's genre choices for its editor. Tags the song first when it hasn't been yet (a bounded
 * wait), so `pending` asks the editor to call again.
 */
export async function getSongGenreOptions({ id, user }: { id: number; user: SessionUser }) {
  let song = await readEditableSong(id, user);
  const state = song.musicTags ? 'tagged' : await tagAndApplySong(song.id);
  if (state === 'tagged' && !song.musicTags) song = await readEditableSong(id, user);
  return {
    pending: state === 'pending',
    genre: song.genre ?? null,
    options: genreOptionsFor(song, user),
    tags: await readOwnSongTags(song.id, song.genre),
  };
}

/**
 * Attaches a plain label to the song, creating a new name as a user tag. Insert only: a row the
 * song already has for that tag (one a moderator disabled included) is never changed.
 */
export async function addSongTag({ id, name, user }: AddSongTagInput & { user: SessionUser }) {
  const song = await readEditableSong(id, user);
  // Every genre's tag, not only the song's own: the owner attaches one only through the genre select.
  if (isSongGenreTagName(name)) throw throwBadRequestError(SONG_TAG_UNAVAILABLE_MESSAGE);
  const { genre } = song;

  const tags = await readOwnSongTags(song.id, genre);
  if (tags.some((t) => t.name === name)) return { tags };
  if (tags.length >= SONG_TAG_LIMIT) throw throwBadRequestError(SONG_TAG_LIMIT_MESSAGE);

  await findOrCreateTagsByName([name]);
  const tag = await findAttachableTag(name);
  if (!tag || (await hasSongTagRow(song.id, tag.id)))
    throw throwBadRequestError(SONG_TAG_UNAVAILABLE_MESSAGE);
  await attachSongTag(song.id, tag.id);
  await afterSongTagsChanged(song);

  return { tags: await readOwnSongTags(song.id, genre) };
}

/** Removes a tag a person attached to the song; never a scanner's row or the genre's tag. */
export async function removeSongTag({
  id,
  tagId,
  user,
}: RemoveSongTagInput & { user: SessionUser }) {
  const song = await readEditableSong(id, user);
  const tags = await readOwnSongTags(song.id, song.genre);
  if (!tags.some((t) => t.id === tagId)) throw throwBadRequestError(SONG_TAG_NOT_REMOVABLE_MESSAGE);

  await detachSongTag(song.id, tagId);
  await afterSongTagsChanged(song);

  return { tags: tags.filter((t) => t.id !== tagId) };
}

/** Looks up a version an uploader may credit to their images, or throws not found. */
export async function findCreditableModelVersion(modelVersionId: number, user: SessionUser) {
  const modelVersion = await dbRead.modelVersion.findFirst({
    where: { id: modelVersionId },
    select: {
      ...modelVersionVisibilitySelect,
      model: {
        select: { ...modelVersionVisibilitySelect.model.select, name: true, id: true, type: true },
      },
      name: true,
    },
  });

  if (!modelVersion || !(await canViewModelVersion(modelVersion, user)))
    throw throwNotFoundError(MODEL_VERSION_NOT_FOUND);
  return modelVersion;
}

type CreditableModelVersion = Awaited<ReturnType<typeof findCreditableModelVersion>>;

/**
 * Credits every version to every image as uploader-asserted (`detected: false`), in one locked
 * insert with one round of cache busting. `skipOnSite` leaves on-site generations out instead of
 * refusing the whole call.
 */
export async function creditResourcesToImages({
  imageIds,
  modelVersions,
  user,
  skipOnSite = false,
}: {
  imageIds: number[];
  modelVersions: CreditableModelVersion[];
  user: SessionUser;
  skipOnSite?: boolean;
}) {
  if (!imageIds.length) {
    throw throwBadRequestError('Must include at least one image.');
  }
  if (!modelVersions.length) return [];

  // Read from primary — users can attach a resource within seconds of posting
  // the image, so the replica (5-10s lag) would return fewer rows and throw
  // a spurious "Image not found".
  const images = await dbWrite.image.findMany({
    where: { id: { in: imageIds } },
    select: { id: true, postId: true, meta: true, type: true },
  });

  if (images.length !== imageIds.length) {
    throw throwNotFoundError(`Image${imageIds.length > 1 ? 's' : ''} not found.`);
  }
  let creditableIds = imageIds;
  if (skipOnSite) {
    creditableIds = images.filter((image) => canAddManualResources(image)).map((x) => x.id);
    if (!creditableIds.length) return [];
  } else if (images.some((image) => !canAddManualResources(image))) {
    // TODO technically this can be called with a combo of on/off site imgs
    throw throwBadRequestError('Cannot add resources to on-site generations.');
  }

  const adding = modelVersions.map((version) => ({
    modelVersionId: version.id,
    modelType: version.model.type,
  }));
  const createdResources = await dbWrite.$transaction(async (tx) => {
    // Serialises concurrent adds to the same image, so two requests cannot both pass the limit check.
    await tx.$queryRaw`SELECT id FROM "Image" WHERE id IN (${Prisma.join(
      creditableIds
    )}) ORDER BY id FOR UPDATE`;
    const existing = await tx.imageResourceHelper.findMany({
      where: { imageId: { in: creditableIds } },
      select: { imageId: true, modelVersionId: true, modelType: true, detected: true },
    });
    for (const imageId of creditableIds) {
      const error = getManualResourceLimitError(
        existing.filter((r) => r.imageId === imageId),
        adding
      );
      if (error) throw throwBadRequestError(error);
    }

    return tx.imageResourceNew.createManyAndReturn({
      data: creditableIds.flatMap((imageId) =>
        adding.map(({ modelVersionId }) => ({ modelVersionId, imageId, detected: false }))
      ),
      skipDuplicates: true,
      select: { modelVersionId: true, imageId: true },
    });
  });

  if (createdResources.length > 0) {
    await flagImagesOnRestrictedVersions({
      modelVersionIds: uniq(createdResources.map((x) => x.modelVersionId)),
      imageIds: uniq(createdResources.map((x) => x.imageId)),
    });
    await queueImageSearchIndexUpdate({
      ids: uniq(createdResources.map((x) => x.imageId)),
      action: SearchIndexUpdateQueueAction.Update,
    });
  }

  // TODO are these necessary?
  // - Cache Busting

  await imageResourcesCache.refresh(createdResources.map((x) => x.imageId));
  await bustCacheTag(`images-user:${user.id}`);
  for (const version of modelVersions) {
    await bustCacheTag(`images-modelVersion:${version.id}`);
    await bustCacheTag(`images-model:${version.model.id}`);
  }

  // Once per post, not per image: every image of a post shares its caches.
  const postIds = uniq(images.map((image) => image.postId).filter(isDefined));
  if (postIds.length) {
    await Promise.all(postIds.map((postId) => preventReplicationLag('postImages', postId)));
    await bustCachesForPosts(postIds);
  }

  return dbWrite.imageResourceHelper.findMany({
    where: {
      imageId: { in: createdResources.map((x) => x.imageId) },
      modelVersionId: { in: createdResources.map((x) => x.modelVersionId) },
    },
  });
}

export const addResourceToPostImage = async ({
  id: imageIds,
  modelVersionId,
  user,
}: AddResourceToPostImageInput & { user: SessionUser }) => {
  if (!imageIds.length) {
    throw throwBadRequestError('Must include at least one image.');
  }
  const modelVersion = await findCreditableModelVersion(modelVersionId, user);
  return creditResourcesToImages({ imageIds, modelVersions: [modelVersion], user });
};

export const removeResourceFromPostImage = ({
  id: imageId,
  modelVersionId,
  userId,
  isModerator,
}: RemoveResourceFromPostImageInput & { userId: number; isModerator: boolean }) =>
  removeImageResource({
    imageId,
    modelVersionId,
    userId,
    isModerator,
    via: 'post.removeResourceFromImage',
  });

type Editor = {
  user: SessionUser;
  servableLevels: number;
  ownerSeesHeld?: boolean;
  /** `actsAsModerator(ctx)`: a moderator moves an image held only for a 'minor' review. */
  asModerator?: boolean;
};

/**
 * Whether an image counts, or will once scanned, toward the version level
 * (`imageDerivedVersionLevelSql`): an unrated image counts as soon as its scan rates it.
 */
const countsTowardVersionLevel = (nsfwLevel: number) => nsfwLevel !== NsfwLevel.Blocked;

/**
 * The post's images this editor may not move (`ids`, `indexes`): those it did not list, and those
 * `getPostEditImages` does not serve it (held for review, unless `notHeldForReviewWhere` clears it
 * for this editor; or outside the request's levels and not the editor's own unrated upload) even if
 * it lists them. They keep their index. `movable` holds the others the editor listed, with their current index and whether the
 * version level counts them.
 */
async function editorHiddenImages(
  postId: number,
  listedIds: number[],
  { user, servableLevels, ownerSeesHeld = false, asModerator = false }: Editor
) {
  // primary: decides which indexes the reorder write that follows may take
  const images = await dbWrite.image.findMany({
    where: { postId },
    select: { id: true, index: true, needsReview: true, nsfwLevel: true, userId: true },
  });
  const listed = new Set(listedIds);
  const isHidden = (image: (typeof images)[number]) =>
    !listed.has(image.id) ||
    !isClearOfReviewHold(image, user.id, servableView({ asOwner: ownerSeesHeld, asModerator })) ||
    !isServableLevelOrOwnUnrated(image, servableLevels, user.id);
  const hidden = images.filter(isHidden);
  const movable = new Map(
    images
      .filter((image) => !isHidden(image))
      .map((image) => [
        image.id,
        { index: image.index ?? 0, counted: countsTowardVersionLevel(image.nsfwLevel) },
      ])
  );
  return {
    ids: new Set(hidden.map((image) => image.id)),
    indexes: new Set(hidden.map((image) => image.index ?? 0)),
    movable,
    images: images.map((image) => ({
      id: image.id,
      index: image.index,
      nsfwLevel: image.nsfwLevel,
      pinned: isHidden(image),
    })),
  };
}

// `index` as stored: the version level sorts a null index after every number.
type RankedImage = { id: number; index: number | null; nsfwLevel: number; pinned: boolean };

/**
 * Whether writing `positions` would change, for any pinned image, how many images the version
 * level counts sit ahead of it (or level with it): now, once unrated images are rated, or if any
 * Blocked image is later cleared. The reorder refuses such a write.
 */
export function shiftsPinnedRank(
  images: RankedImage[],
  positions: Array<{ type: 'image' | 'text'; id: number; index: number }>
) {
  const moved = new Map(positions.filter((p) => p.type === 'image').map((p) => [p.id, p.index]));
  const before = (image: RankedImage) => image.index ?? Infinity;
  const after = (image: RankedImage) => moved.get(image.id) ?? image.index ?? Infinity;
  const views = [
    (image: RankedImage) => image.nsfwLevel !== 0 && countsTowardVersionLevel(image.nsfwLevel),
    (image: RankedImage) => countsTowardVersionLevel(image.nsfwLevel),
    // Every image: a Blocked verdict can be lifted on review, and the image then counts.
    () => true,
  ];
  return views.some((counts) => {
    const rank = (pin: RankedImage, at: (image: RankedImage) => number) => {
      const others = images.filter((image) => counts(image) && image.id !== pin.id);
      const pinAt = at(pin);
      return `${others.filter((image) => at(image) < pinAt).length}:${
        others.filter((image) => at(image) === pinAt).length
      }`;
    };
    return images.some((pin) => pin.pinned && rank(pin, before) !== rank(pin, after));
  });
}

type Hidden = Awaited<ReturnType<typeof editorHiddenImages>>;
type Placed = { type: 'image' | 'text'; id: number };

const sortedIndexes = (items: Placed[], hidden: Hidden) =>
  items.map((item) => hidden.movable.get(item.id)?.index ?? 0).sort((a, b) => a - b);

/**
 * Indexes for `order`, in order. `ownSlots`: the images trade the indexes they already hold.
 * Otherwise items are numbered from 0 in the editor's order, skipping the pinned images' and
 * `reserved` indexes. Either way each pinned image keeps the same images-ahead counts
 * `shiftsPinnedRank` checks: own slots trade within the images the version level counts and
 * within the rest; numbered, every image fills the stretches between pinned images up to the
 * count each held before, and texts take the room left over.
 */
function placeAroundPinned(
  order: Placed[],
  hidden: Hidden,
  { ownSlots, reserved = new Set<number>() }: { ownSlots: boolean; reserved?: Set<number> }
) {
  const seen = new Set<string>();
  const items = order.filter((item) => {
    const key = `${item.type}:${item.id}`;
    return !seen.has(key) && !!seen.add(key);
  });
  const isCounted = (item: Placed) =>
    item.type === 'image' && !!hidden.movable.get(item.id)?.counted;
  const isImage = (item: Placed) => item.type === 'image' && hidden.movable.has(item.id);

  const index = new Map<Placed, number>();
  if (ownSlots) {
    const groups = hidden.ids.size
      ? [items.filter(isCounted), items.filter((item) => !isCounted(item))]
      : [items];
    for (const group of groups) {
      const slots = sortedIndexes(group, hidden);
      group.forEach((item, i) => index.set(item, slots[i]));
    }
    return items.map((item) => ({ ...item, index: index.get(item)! }));
  }

  // Stretch k runs up to the k-th pinned index; the last one is open.
  const pins = [...hidden.indexes].sort((a, b) => a - b);
  const last = pins.length;
  const stretchOf = (at: number) => pins.filter((pin) => pin < at).length;
  const blocked = new Set([...pins, ...reserved]);
  const room = pins.map((pin, k) => {
    let free = 0;
    for (let at = k ? pins[k - 1] + 1 : 0; at < pin; at++) if (!blocked.has(at)) free++;
    return free;
  });
  const quota = pins.map(() => 0);
  for (const item of items.filter(isImage)) {
    const k = stretchOf(hidden.movable.get(item.id)!.index);
    if (k < last) quota[k]++;
  }
  const used = pins.map(() => 0);
  const usedCounted = pins.map(() => 0);
  const stretch = new Map<Placed, number>();
  let k = 0;
  for (const item of items) {
    let at;
    if (isImage(item)) {
      while (k < last && usedCounted[k] >= quota[k]) k++;
      at = k;
      if (at < last) usedCounted[at]++;
    } else {
      at = k;
      while (at < last && room[at] - used[at] <= quota[at] - usedCounted[at]) at++;
    }
    if (at < last) used[at]++;
    stretch.set(item, at);
  }

  let at = 0;
  for (let s = 0; s <= last; s++) {
    if (s) at = Math.max(at, pins[s - 1] + 1);
    for (const item of items.filter((item) => stretch.get(item) === s)) {
      while (blocked.has(at)) at++;
      index.set(item, at++);
    }
  }
  return items.map((item) => ({ ...item, index: index.get(item)! }));
}

/**
 * Without `items` (an editor from before text items, or with them off), a post that has text keeps
 * every text row where it is: the listed images trade the indexes those images already hold.
 * Otherwise they are numbered from 0, around the images the editor may not move.
 */
async function imageOnlyReorder(postId: number, imageIds: number[], editor: Editor) {
  const hidden = await editorHiddenImages(postId, imageIds, editor);
  const hasText = await dbWrite.postText.count({ where: { postId }, take: 1 });
  const order = imageIds
    .filter((id) => !hidden.ids.has(id) && (!hasText || hidden.movable.has(id)))
    .map((id) => ({ type: 'image' as const, id }));
  return { hidden, positions: placeAroundPinned(order, hidden, { ownSlots: !!hasText }) };
}

/**
 * The editor's whole reading order, numbered from 0 around the images it may not move and any
 * text rows it did not send.
 */
async function itemsReorder(
  postId: number,
  items: NonNullable<ReorderPostImagesInput['items']>,
  editor: Editor
) {
  const ids = (type: 'image' | 'text') => items.filter((i) => i.type === type).map((i) => i.id);
  const hidden = await editorHiddenImages(postId, ids('image'), editor);
  const order = items.filter((item) => item.type === 'text' || !hidden.ids.has(item.id));
  // primary: decides which indexes the reorder write that follows may take
  const unlistedTexts = await dbWrite.postText.findMany({
    where: { postId, id: { notIn: ids('text') } },
    select: { index: true },
  });
  return {
    hidden,
    positions: placeAroundPinned(order, hidden, {
      ownSlots: false,
      reserved: new Set(unlistedTexts.map((text) => text.index)),
    }),
  };
}

/** Writes the editor's order and returns the index each item it may move now has. */
export const reorderPostImages = async ({
  id: postId,
  imageIds,
  items,
  ...editor
}: ReorderPostImagesInput & Editor) => {
  const { hidden, positions } = items
    ? await itemsReorder(postId, items, editor)
    : await imageOnlyReorder(postId, imageIds, editor);
  // Fail closed: placement is meant to keep this, and a write that breaks it is refused.
  if (shiftsPinnedRank(hidden.images, positions))
    throw throwBadRequestError('This order could not be saved.');
  await dbWrite.$transaction(
    positions.map(({ type, id, index }) =>
      type === 'image'
        ? dbWrite.image.update({ where: { id, postId }, data: { index } })
        : dbWrite.postText.update({ where: { id, postId }, data: { index } })
    )
  );

  await updatePostNsfwLevel(postId);
  await bustCachesForPosts(postId);
  // The version level counts the first 20 images by index, so an order change can move one in or out.
  await enqueueJobs([
    { entityId: postId, entityType: EntityType.Post, type: JobQueueType.UpdateNsfwLevel },
  ]);

  return positions;
};

/**
 * Unfiltered: includes rows from images the viewer may not open. Filter before returning to anyone
 * but the owner or a moderator.
 */
const readPostResourceRows = (id: number) =>
  dbRead.postResourceHelper.findMany({ where: { postId: id }, orderBy: { modelName: 'asc' } });

/**
 * Moderators get every row. Anyone else gets rows of models they may see
 * (`getModelIdsVisibleToViewer`; a row with no model is dropped). The post's owner gets them from
 * all its images; others only from images they may open, each row naming such an image.
 */
export const getPostResources = async ({
  id,
  userId,
  isModerator,
}: GetByIdInput & {
  // Required, though either may be undefined: every caller says whose view it reads.
  userId: number | undefined;
  isModerator: boolean | undefined;
}) => {
  const [rows, post, images] = await Promise.all([
    readPostResourceRows(id),
    dbRead.post.findUnique({ where: { id }, select: { userId: true } }),
    dbRead.image.findMany({ where: { postId: id }, select: { id: true } }),
  ]);
  if (isModerator || !rows.length) return rows;

  if (userId !== undefined && post?.userId === userId) {
    const visibleModelIds = await getModelIdsVisibleToViewer(
      rows.map((row) => row.modelId).filter(isDefined),
      { id: userId }
    );
    return rows.filter((row) => row.modelId != null && visibleModelIds.has(row.modelId));
  }

  const visibleIds = await getImageIdsVisibleToViewer({
    ids: images.map((image) => image.id),
    userId,
    isModerator,
  });
  if (!visibleIds.size) return [];

  const used = await dbRead.imageResourceNew.findMany({
    where: { imageId: { in: [...visibleIds] } },
    select: { imageId: true, modelVersionId: true },
    orderBy: { imageId: 'asc' },
  });
  const imageByVersion = new Map<number, number>();
  for (const { imageId, modelVersionId } of used)
    if (!imageByVersion.has(modelVersionId)) imageByVersion.set(modelVersionId, imageId);

  const visibleModelIds = await getModelIdsVisibleToViewer(
    rows.map((row) => row.modelId).filter(isDefined),
    { id: userId }
  );

  return rows.flatMap((row) => {
    const imageId = imageByVersion.get(row.modelVersionId);
    if (imageId === undefined) return [];
    if (row.modelId == null || !visibleModelIds.has(row.modelId)) return [];
    return [{ ...row, imageId }];
  });
};

type PostResourceCover = Pick<
  ImagesForModelVersions,
  'id' | 'userId' | 'url' | 'type' | 'nsfwLevel' | 'width' | 'height' | 'hash' | 'poi' | 'minor'
>;

/**
 * The covers of a post's resources for its owner (or a moderator), keyed by model version. The
 * cover is the first image of the shared version-image cache that the viewer's browsing level
 * allows; a mature model listed on .com through its face sends only its PG/PG-13 images there.
 * A version of a taken-down model, or of another user's private model, has none. Covers are
 * decoration, so a cache failure yields none rather than an error.
 */
export const getPostResourceCovers = async ({
  id,
  user,
  browsingLevel,
  asOwner,
}: GetByIdInput & {
  user: SessionUser;
  browsingLevel: number;
  /** `credentialViews(ctx).asOwner`: a narrow-scope key gets no owner's covers. */
  asOwner: boolean;
}) => {
  const post = await dbRead.post.findUnique({ where: { id }, select: { userId: true } });
  if (!post || (!(asOwner && post.userId === user.id) && !user.isModerator))
    throw throwAuthorizationError();

  const resources = await readPostResourceRows(id);
  const versionIds = [
    ...new Set(resources.filter((x) => x.name !== 'vae').map((x) => x.modelVersionId)),
  ].filter(isDefined);
  const covers: Record<number, PostResourceCover | null> = Object.fromEntries(
    versionIds.map((versionId) => [versionId, null])
  );
  if (!versionIds.length) return covers;

  const versions = await dbRead.modelVersion.findMany({
    where: { id: { in: versionIds } },
    select: {
      id: true,
      model: {
        select: {
          mode: true,
          nsfw: true,
          nsfwLevel: true,
          sfwName: true,
          sfwCoverImageId: true,
          availability: true,
          userId: true,
        },
      },
    },
  });
  const servable = versions.filter(
    ({ model }) =>
      model.mode !== ModelModifier.TakenDown &&
      (model.availability !== Availability.Private || model.userId === user.id)
  );
  if (!servable.length) return covers;

  const byVersion = await imagesForModelVersionsCache
    .fetch(servable.map((version) => version.id))
    .catch((error: Error) => {
      logToAxiom({
        name: 'post-service',
        type: 'error',
        message: 'post resource covers unavailable',
        error: error.message,
      });
      return undefined;
    });
  if (!byVersion) return covers;

  const showSfwFace = showsSfwFace(browsingLevel);
  for (const { id: versionId, model } of servable) {
    const images = imagesForFace(
      byVersion[versionId]?.images ?? [],
      { nsfw: model.nsfw, hasSfwFace: hasCompleteSfwFace(model) },
      showSfwFace
    ).filter(
      (image) =>
        Flags.intersects(image.nsfwLevel, browsingLevel & allBrowsingLevelsFlag) &&
        // The cache keeps images from private posts; only their owner may see them.
        (image.availability !== Availability.Private || image.userId === user.id)
    );
    const cover = images[0];
    covers[versionId] = cover
      ? {
          id: cover.id,
          userId: cover.userId,
          url: cover.url,
          type: cover.type,
          nsfwLevel: cover.nsfwLevel,
          width: cover.width,
          height: cover.height,
          hash: cover.hash,
          poi: cover.poi,
          minor: cover.minor,
        }
      : null;
  }
  return covers;
};

export const updatePostNsfwLevel = async (ids: number | number[]) => {
  if (!Array.isArray(ids)) ids = [ids];
  ids = [...new Set(ids)].filter(isDefined); // dedupe
  if (!ids.length) return;

  await dbWrite.$executeRawUnsafe(`
    -- Update post NSFW level
    SELECT update_post_nsfw_levels(ARRAY[${ids.join(',')}]);
  `);
};

export const getPostContestCollectionDetails = async ({
  id,
  userId,
  isModerator,
  ownerView = false,
}: GetByIdInput & {
  userId?: number;
  isModerator?: boolean;
  /** Set by the caller from credentialViews(ctx).asOwner. */
  ownerView?: boolean;
}) => {
  const post = await dbRead.post.findUnique({
    where: { id },
    select: { collectionId: true, userId: true },
  });

  if (!post || !post.collectionId)
    return {
      collection: null,
      permissions: null,
      items: [],
    };

  const permissions = await getUserCollectionPermissionsById({
    id: post.collectionId,
    userId,
    isModerator,
  });
  // A collection whose items the viewer may not read answers as none. The post's owner submitted
  // it, so they always see it.
  const isPostOwner = ownerView && !!userId && userId === post.userId;
  if (!isPostOwner && !canReadCollectionItems(permissions))
    return {
      collection: null,
      permissions: null,
      items: [],
    };

  const collection = await getCollectionById({
    input: { id: post.collectionId },
    viewer: !userId ? undefined : ownerView ? { id: userId, isModerator } : {},
  });

  if (!collection || collection?.mode !== CollectionMode?.Contest)
    return {
      collection: null,
      permissions: null,
      items: [],
    };

  const isImageCollection = collection.type === CollectionType.Image;

  const images = isImageCollection
    ? await dbRead.image.findMany({
        where: { postId: id },
        select: { id: true },
      })
    : [];
  const imageIds = isImageCollection
    ? [
        ...(await getImageIdsVisibleToViewer({
          ids: images.map((i) => i.id),
          userId: ownerViewerId(userId, ownerView),
          isModerator,
        })),
      ]
    : [];

  const items = await dbRead.collectionItem.findMany({
    where: {
      collectionId: post.collectionId,
      postId: isImageCollection ? undefined : id,
      imageId: isImageCollection ? { in: imageIds } : undefined,
    },
    select: {
      id: true,
      postId: true,
      imageId: true,
      status: true,
      createdAt: true,
      reviewedAt: true,
      tag: true,
    },
  });

  // Stripped here, not in `getCollectionById`, whose other callers gate on the raw fields.
  const shown = {
    ...collection,
    image: collection.image && imageForViewer(collection.image, false),
  };
  return {
    collection: shown,
    items: items.map((item) => {
      return {
        ...item,
        collection: shown,
      };
    }),
    permissions,
  };
};

export const updatePostCollectionTagId = async ({
  id,
  collectionTagId,
  userId,
  isModerator,
}: UpdatePostCollectionTagIdInput & { userId: number; isModerator?: boolean }) => {
  const post = await dbRead.post.findUnique({
    where: { id },
    select: { collectionId: true, userId: true },
  });

  if (!post || !post.collectionId) return;

  const collection = await getCollectionById({ input: { id: post.collectionId } });

  if (!collection || collection?.mode !== CollectionMode?.Contest) return;

  // Category tags only, and only on entries that have none or a category tag: the rest (judging
  // state and the like) is the system's, as `setCollectionItemsTag` keeps it.
  const categoryTagIds = collection.tags.filter((t) => !t.filterableOnly).map((t) => t.id);
  if (!categoryTagIds.includes(collectionTagId)) throw throwBadRequestError('Invalid tag');

  // An entrant changes their category only while submissions are open; managers and moderators
  // can at any time.
  const { manage } = await getUserCollectionPermissionsById({
    id: post.collectionId,
    userId,
    isModerator,
  });
  if (!manage) {
    const { submissionEndDate } = (collection.metadata ?? {}) as CollectionMetadataSchema;
    if (submissionEndDate && new Date(submissionEndDate) < new Date())
      throw throwBadRequestError('Submissions for this contest are closed');
    if (await isParticipationBanned(userId))
      throw throwBadRequestError(PARTICIPATION_BANNED_MESSAGE);
  }

  const isImageCollection = collection.type === CollectionType.Image;

  const images = isImageCollection
    ? await dbRead.image.findMany({
        where: { postId: id },
      })
    : [];

  await dbWrite.collectionItem.updateMany({
    where: {
      collectionId: post.collectionId,
      postId: isImageCollection ? undefined : id,
      imageId: isImageCollection ? { in: images.map((i) => i.id) } : undefined,
      OR: [{ tagId: null }, { tagId: { in: categoryTagIds } }],
    },
    data: {
      tagId: collectionTagId,
    },
  });
  await bustContestCollectionItemsCache(images.map((i) => i.id));
};

async function refreshSfwFaceLevels(modelIds: number[]) {
  if (!modelIds.length) return;
  const listed = await dbWrite.model.findMany({
    where: {
      id: { in: modelIds },
      nsfw: true,
      sfwName: { not: null },
      sfwCoverImageId: { not: null },
    },
    select: { id: true },
  });
  if (!listed.length) return;
  const { updateModelNsfwLevels } = await import('~/server/services/nsfwLevels.service');
  await updateModelNsfwLevels(listed.map((model) => model.id));
}
