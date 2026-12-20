import { getBrowsingSettingAddons } from '~/server/services/system-cache';
import { assertMayLoosenImagesAs } from '~/server/services/moderator-withheld.service';
import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import { TRPCError } from '@trpc/server';
import { ownerMediaAllowed } from '~/server/common/image-block-marker';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { imageFeedInputForViewer } from '~/server/utils/generation-data-access';
import { withHotSortGate, withoutHotSort } from '~/server/utils/image-hot-sort';
import { withViewerFeedSort } from '~/server/utils/image-feed-sort';
import { isAppealableImage } from '~/shared/utils/appeal';
import {
  ImageSort,
  NotificationCategory,
  SearchIndexUpdateQueueAction,
  ViolationType,
} from '~/server/common/enums';
import { trackLikenessRequests } from '~/server/services/moderator.service';
import { mapToViolationType, tosReasonUserMessage } from '~/server/common/tos-reasons';
import type { Context, ProtectedContext } from '~/server/createContext';
import { dbRead } from '~/server/db/client';
import { getDbWithoutLag } from '~/server/db/db-lag-helpers';
import { getUserFollows, imageTagsCache } from '~/server/redis/caches';
import { reportAcceptedReward } from '~/server/rewards';
import type { GetByIdInput } from '~/server/schema/base.schema';
import {
  assertImageVisibleToViewer,
  canSeeSongs,
} from '~/server/services/image-visibility.service';
import {
  getUserCollectionPermissionsById,
  removeEntityFromAllCollections,
} from '~/server/services/collection.service';
import {
  addBlockedImage,
  deleteImagesWithOutcome,
  imagesPendingDeletion,
  getAllImagesIndex,
  getImagesForModelVersionCache,
  getPostDetailByImageId,
  queueImageSearchIndexUpdate,
  setVideoThumbnail,
  updateImageAcceptableMinor,
  raiseOwnImageNsfwLevel,
  updateImageNsfwLevel,
  rerateLiftedSongs,
  getOpenImageReportIds,
  updateImageReportStatusByReason,
  logCsamBlocklistNoHash,
  writeModeratorBlock,
  logNoticeUnderReview,
} from '~/server/services/image.service';
import { feedHydrateQuery, hydrateWithReadRescue } from '~/server/services/feed-primary.service';
import {
  fillTurfPage,
  getHatTurfFeedEvent,
  readMyTurfPage,
  readTurfRankPage,
  turfHiddenIds,
} from '~/server/events/turf/turf-feed';
import {
  clearReviewFlagsOnBlock,
  keepPendingAppealFlags,
} from '~/server/services/image-appeal-flag';
import { clearAccountDeletionImageMarkers } from '~/server/services/account-deletion-image-markers';
import {
  getRequestBrowsingLevel,
  requestServableLevels,
  modelFaceReader,
} from '~/server/utils/browsing-level';
import { shownReviewImageLevelsFor } from '~/server/utils/review-image-levels';
import { holdLeavesImage } from '~/server/utils/held-level';
import { resolveStrictestAddons } from '~/shared/constants/browsing-settings-addons';
import { DELETE_PROCESSING_MESSAGE } from '~/shared/constants/delete-after-review.constants';
import { filterImagesForViewer } from '~/server/utils/model-getall-images';
import { withServedResourceNames } from '~/shared/utils/model-sfw-face';
import { getServedModelNames } from '~/server/services/model-sfw-face.service';
import { readImageAppChip } from '~/server/services/blocks/image-app-chip.service';
import { buildSearchActor } from '~/server/meilisearch/client';
import {
  getHeldGalleryLevel,
  getGalleryPostIds,
  isModelGalleryWithheld,
  getHeldLevelsByPost,
  holdShowcaseImages,
  getGallerySettingsByModelId,
} from '~/server/services/model.service';
import {
  canConfirmReRemoval,
  heldRemovalSummary,
  holdRemovals,
} from '~/server/services/image-removal-hold.service';
import { createNotification } from '~/server/services/notification.service';
import { queueComicsForPanelImage } from '~/server/services/nsfwLevels.service';
import { queueDocumentsForBlockedImages } from '~/server/services/image-models-reindex.service';
import { bustCachesForPosts } from '~/server/services/post.service';
import { amIBlockedByUser, refreshProfilePicturesForImages } from '~/server/services/user.service';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import { songNoticeSubject, songTosNoticeDetails } from '@civitai/db-queries/profile-picture-clear';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import {
  getSongCoverForRemoval,
  HELD_SONG_COVER_MESSAGE,
  NO_SONG_COVER_MESSAGE,
} from '~/server/services/song-cover-removal.service';
import { MediaType, MetricTimeframe } from '~/shared/utils/prisma/enums';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import {
  actsAsModerator,
  canViewImageMedia,
  credentialViewer,
  keepCrawlerAnswerOutOfEdgeCache,
  viewerCanSeeImageMedia,
  withoutMedia,
} from '~/server/utils/image-media-visibility';
import { getEventDecorationsForEntity } from '~/server/services/cosmetic.service';
import { eventViewerOf } from '~/server/events/event-viewer';
import {
  allBrowsingLevelsFlag,
  getNsfwLevelDeprecatedReverseMapping,
} from '~/shared/constants/browsingLevel.constants';
import {
  credentialViews,
  isSessionOrFullUserKey,
} from '~/server/services/oauth/enforce-token-scope';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { Flags } from '~/shared/utils/flags';
import {
  BlockImageReason,
  CollectionItemStatus,
  CollectionMode,
  EntityType,
  ReportReason,
  ReportStatus,
} from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { closeAppealsDeletedByOwner } from '~/server/services/report.service';
import type {
  GetEntitiesCoverImage,
  GetImageInput,
  GetInfiniteImagesOutput,
  GetOwnScanFailuresInput,
  ImageModerationSchema,
  SetTosViolationSchema,
  SetVideoThumbnailInput,
  UpdateImageAcceptableMinorInput,
  UpdateImageNsfwLevelOutput,
} from './../schema/image.schema';
import {
  getInfiniteImagesSchema,
  isOwnMediaTabRead,
  requiresImageDbPath,
} from './../schema/image.schema';
import { getOwnScanFailurePage } from '~/server/services/image-scan-failures.service';
import {
  getAllImages,
  getEntityCoverImage,
  getImage,
  getImageContestCollectionDetails,
  getImageResources,
  getImageStats,
  getReportViolationDetailsForImages,
  getResourceIdsForImages,
  getTagNamesForImages,
} from './../services/image.service';
import { imagesFeedWithoutIndexCounter } from '~/server/prom/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { moderatorApp } from '~/server/services/moderator-app.service';
import { ModeratorClientError } from '@civitai/moderation';
import { resolveClientIpOrNull } from '~/server/utils/client-ip';
import { seesReportListed } from '~/server/utils/report-listed-viewer';

export const moderateImageHandler = async ({
  input,
  ctx,
}: {
  input: ImageModerationSchema;
  ctx: ProtectedContext;
}) => {
  try {
    // Delegated to the moderator spoke, which owns image moderation now: block/unblock + every side effect
    // (pHash blocklist, DeleteTOS analytics, tos-violation notification, gallery/comic invalidation).
    // We stay the thin authed proxy because the client callers (NeedsReviewBadge, UnblockImage)
    // can't hold the internal token. `violationType`/`violationDetails` aren't forwarded — no
    // live caller sets them, and the spoke derives the same values via mapToViolationType + report details.
    const { restored, kept } = await moderatorApp.imageModerate({
      ids: input.ids,
      reviewAction: input.reviewAction,
      userId: ctx.user.id,
      ip: resolveClientIpOrNull(ctx.req) ?? undefined,
      userAgent: ctx.req.headers['user-agent'],
    });
    // The spoke, called with the service token, has no moderator session to ask for a lifted song's
    // re-rate: rated here. Songs only: other images keep the spoke's own unblock. The unblock has
    // landed, so a failure only logs.
    if (input.reviewAction === 'unblock')
      await rerateLiftedSongs(input.ids).catch((e: Error) =>
        logToAxiom({ type: 'error', name: 'unblock-rerate', imageIds: input.ids, error: e.message })
      );
    return { restored, kept };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    // A spoke 4xx is a refusal, not a server fault: surface it as the matching tRPC code with the
    // spoke's message, not a generic 500.
    if (error instanceof ModeratorClientError && error.status && error.status < 500)
      throw new TRPCError({
        code:
          error.status === 409 ? 'CONFLICT' : error.status === 403 ? 'FORBIDDEN' : 'BAD_REQUEST',
        message: error.message,
        cause: error,
      });
    throw throwDbError(error);
  }
};

export const deleteImageHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: ProtectedContext;
}) => {
  try {
    const tagsByImage = await imageTagsCache.fetch(input.id);
    const imageTags = (tagsByImage[input.id]?.tags ?? [])
      .filter((tag) => tag.concrete)
      .map((tag) => ({ tagName: tag.tagName }));

    const {
      deleted: [image],
      kept: [kept],
    } = await deleteImagesWithOutcome([input.id], { actor: ctx.user });

    if (image) {
      // The deleter, not the content's owner: a moderator delete must not close the owner's appeal.
      await closeAppealsDeletedByOwner({
        entityType: EntityType.Image,
        entityIds: [input.id],
        ownerId: ctx.user.id,
      });
      await ctx.track.images([
        {
          type: 'Delete',
          imageId: input.id,
          nsfw: getNsfwLevelDeprecatedReverseMapping(image.nsfwLevel),
          tags: imageTags.map((x) => x.tagName),
          ownerId: image.userId,
        },
      ]);
    }

    // A member's own delete answers the same whether it went or any hold kept it, a review they can
    // see included: that one lasts until the report is sent, so telling it apart would say when.
    if (!ctx.user.isModerator) return { deleteNotice: DELETE_PROCESSING_MESSAGE };
    if (kept) return { deleteAfterReview: true as const };
    // The id only: the deleted row also carries its moderation state, which is not the caller's to see.
    return image ? { id: image.id } : null;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const setTosViolationHandler = async ({
  input,
  ctx,
}: {
  input: SetTosViolationSchema;
  ctx: ProtectedContext;
}) => {
  try {
    const { user, ip } = ctx;
    const { id, violationType, violationDetails } = input;
    if (!user.isModerator) throw throwAuthorizationError('Only moderators can set TOS violation');

    // Get details of the image
    const image = await dbRead.image.findFirst({
      where: { id },
      select: {
        nsfwLevel: true,
        userId: true,
        postId: true,
        type: true,
        pHash: true,
        post: {
          select: {
            title: true,
          },
        },
      },
    });
    if (!image) throw throwNotFoundError(`No image with id ${id}`);

    // Before anything changes: a held removal leaves the image, its reports and its owner untouched
    // until a second moderator confirms it.
    if (!(await canConfirmReRemoval(user))) {
      const { held } = await holdRemovals(
        [
          {
            imageId: id,
            violationType,
            violationDetails,
            reportIds: await getOpenImageReportIds(id, ReportReason.TOSViolation),
          },
        ],
        user.id,
        'site.setTosViolation'
      );
      if (held.length) return { ...image, held: heldRemovalSummary(held)[0] };
    }

    // Block image
    // This used to be a delete, but the mod team prefers to have the clean up happen later
    // 🔴 `moderatorId` records that a moderator took this image down, in the block's own transaction
    // (see writeModeratorBlock). Without it the takedown reads as an automated block.
    const written = await writeModeratorBlock(
      [id],
      { blockedBy: user.id, violationType, reportReason: ReportReason.TOSViolation },
      { moderatorId: user.id }
    );
    const held = written.held.has(id);
    // Held or not: the block is written, and a dismissed review must not bring the copy back.
    if (violationType === ViolationType.LikenessRequest) await trackLikenessRequests(user.id, [id]);

    if (!held) {
      if (written.underReview.has(id)) logNoticeUnderReview([{ id, userId: image.userId }]);
      // Update all reports with this comment id to actioned
      const affectedReports = await updateImageReportStatusByReason({
        id,
        reason: ReportReason.TOSViolation,
        status: ReportStatus.Actioned,
        actorId: user.id,
      });
      // Reward users for accepted reports
      await Promise.allSettled(
        affectedReports.map((report) =>
          reportAcceptedReward.apply({ userId: report.userId, reportId: report.id }, { ip })
        )
      );

      if (!isFeedbackCaptureOwner(image.userId)) {
        // A song, or a postless image that may be a song's own cover, names the song; a lookup that
        // fails sends the image wording rather than no notice.
        const song =
          image.type === MediaType.audio || (image.type === MediaType.image && !image.postId)
            ? await songNoticeSubject(kyselyRead, id).catch(() => null)
            : null;
        await createNotification({
          userId: image.userId,
          type: 'tos-violation',
          category: NotificationCategory.System,
          key: `tos-violation:image:${crypto.randomUUID()}`,
          details: {
            ...(song
              ? songTosNoticeDetails(song)
              : {
                  modelName: image.post?.title ?? `post #${image.postId as number}`,
                  entity: 'image',
                  url: `/images/${id}`,
                }),
            // Only the moderator's explicit pick; the inferred fallback below is for analytics, not the user.
            ...(violationType ? { reason: tosReasonUserMessage(violationType) } : {}),
          },
        }).catch();
      }
    }

    await clearReviewFlagsOnBlock([id]);
    await keepPendingAppealFlags([id]);
    await refreshProfilePicturesForImages([id]);

    // A moderator block outranks an account-deletion grace block; leaving the grace breadcrumbs on
    // would let a later account restore un-block what was just moderated.
    await clearAccountDeletionImageMarkers({ ids: [id] });

    // Remove image from all collections
    await removeEntityFromAllCollections('image', id);

    await queueImageSearchIndexUpdate({ ids: [id], action: SearchIndexUpdateQueueAction.Delete });
    // Re-queue the parent comic project (if any) so the search index
    // re-evaluates visibility against the new (Blocked) Image state.
    await queueComicsForPanelImage(id);
    if (image.postId) await bustCachesForPosts(image.postId);
    // After the steps that hide the image: a blocklist write that throws must not skip them.
    const pHash = written.pHashes.get(id);
    if (!pHash && written.removedForCsam.has(id)) logCsamBlocklistNoHash([id], 'block');
    // The requeue follows the blocklist write and runs when it throws: the block has landed.
    try {
      if (pHash)
        await addBlockedImage({
          hash: pHash,
          // A CSAM entry only for a confirmed CSAM block; the review flag alone writes TOS.
          reason: written.removedForCsam.has(id) ? BlockImageReason.CSAM : BlockImageReason.TOS,
          context: { step: 'block', imageIds: [id], actorUserId: user.id },
        });
    } finally {
      await queueDocumentsForBlockedImages([id]);
    }

    // Look up report details for violation type resolution
    const reportDetails = await getReportViolationDetailsForImages([id]);
    const resolvedViolationType = violationType ?? mapToViolationType(null, reportDetails[id]);

    const imageTags = await getTagNamesForImages([id]);
    const imageResources = await getResourceIdsForImages([id]);
    await ctx.track.images([
      {
        type: 'DeleteTOS',
        imageId: id,
        nsfw: getNsfwLevelDeprecatedReverseMapping(image.nsfwLevel),
        tags: imageTags[id] ?? [],
        resources: imageResources[id] ?? [],
        tosReason: 'manual',
        violationType: resolvedViolationType,
        violationDetails: violationDetails ?? reportDetails?.[id]?.comment ?? '',
        ownerId: image.userId,
        userId: ctx.user.id,
      },
    ]);
    return { ...image, held: null };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// #region [new handlers]
/** The owner a taken-down model's gallery is shown to, on the same credentials as `actsAsModerator`. */
const galleryOwnerId = (ctx: Context) =>
  ctx.user && isSessionOrFullUserKey(ctx) ? ctx.user.id : undefined;

/** Whether the request's model gallery is withheld from this viewer (see `isModelGalleryWithheld`). */
const isGalleryWithheldFrom = (ctx: Context, input: Parameters<typeof isModelGalleryWithheld>[0]) =>
  actsAsModerator(ctx) ? false : isModelGalleryWithheld(input, galleryOwnerId(ctx));

/**
 * The images a model gallery hides on the version, when the gallery fetches the rest of one of its
 * posts (`postId` beside the model and version, `usePostImagesWithTail`): the gallery leaves them
 * out, so that fetch must too, for every viewer. A request with `hidden` (sent by the gallery's
 * show-hidden view; on this endpoint it reads the viewer's own Hide list) keeps them. feed-go's
 * ServeInfinite applies the same rule. If the settings cannot be read, the page is served unfiltered
 * rather than failed: the client filters the same ids (`usePostImagesWithTail`).
 */
async function galleryHiddenImageIds(input: {
  postId?: number;
  modelId?: number;
  modelVersionId?: number;
  hidden?: boolean;
}) {
  if (!input.postId || !input.modelId || !input.modelVersionId || input.hidden) return undefined;
  try {
    const settings = await getGallerySettingsByModelId({ id: input.modelId });
    const ids = settings?.hiddenImages?.[input.modelVersionId];
    return ids?.length ? new Set(ids) : undefined;
  } catch (error) {
    logToAxiom({
      type: 'warning',
      name: 'post-tail-gallery-settings-read',
      message: 'gallery settings unreadable; post tail served without the gallery hidden images',
      modelId: input.modelId,
      error: safeError(error),
    });
    return undefined;
  }
}

/** The `postIds` this viewer may be served for the request, or null for none (see `getGalleryPostIds`). */
const galleryPostIdsFor = async (ctx: Context, input: Parameters<typeof getGalleryPostIds>[0]) =>
  actsAsModerator(ctx) ? { postIds: input.postIds } : getGalleryPostIds(input, galleryOwnerId(ctx));
/**
 * "Remove cover" on a song: the ToS removal of the song's own cover alone, with its own violation
 * type and owner notice; the song stays public with the placeholder. Read on the primary, so a cover
 * held moments ago is refused. A held cover is refused for every moderator: the main app has no
 * CSAM-review grant.
 */
export const removeSongCoverHandler = async ({
  input,
  ctx,
}: {
  input: SetTosViolationSchema;
  ctx: ProtectedContext;
}) => {
  if (!ctx.user.isModerator) throw throwAuthorizationError('Only moderators can remove a cover');
  const cover = await getSongCoverForRemoval(kyselyWrite, input.id);
  if (!cover) throw throwBadRequestError(NO_SONG_COVER_MESSAGE);
  if (cover.held) throw throwBadRequestError(HELD_SONG_COVER_MESSAGE);
  return setTosViolationHandler({ input: { ...input, id: cover.coverId }, ctx });
};

export const getImagesForModelVersionHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  if (await isGalleryWithheldFrom(ctx, { modelVersionId: input.id })) return {};
  const [byVersion, version] = await Promise.all([
    getImagesForModelVersionCache([input.id], ctx.user ?? undefined),
    dbRead.modelVersion
      .findUnique({
        where: { id: input.id },
        select: { modelId: true, model: { select: { userId: true, minor: true, sfwOnly: true } } },
      })
      .then(async (row) => {
        if (!row) return row;
        // A just-written hold is read from the primary while the replica may not have it yet.
        const db = await getDbWithoutLag('model', row.modelId);
        if (db === dbRead) return row;
        const model = await db.model.findUnique({
          where: { id: row.modelId },
          select: { userId: true, minor: true, sfwOnly: true },
        });
        return model ? { ...row, model } : row;
      }),
  ]);
  // A minor or SFW-only model's showcase is held at its gallery level, as in the gallery.
  const wholeShowcase =
    actsAsModerator(ctx) || (!!version && galleryOwnerId(ctx) === version.model.userId);
  // A version with no row has no model to clear it, so it serves none of its images.
  const shown = wholeShowcase
    ? byVersion
    : !version
    ? {}
    : await holdShowcaseImages(
        byVersion,
        new Map([
          [
            input.id,
            {
              modelId: version.modelId,
              minor: version.model.minor,
              sfwOnly: version.model.sfwOnly,
            },
          ],
        ])
      );
  // Not resolved at the viewer's own level (the request carries none), so at the strictest level
  // a viewer here could pick.
  const settings = resolveStrictestAddons(
    await getBrowsingSettingAddons(),
    requestServableLevels(ctx),
    { isModerator: actsAsModerator(ctx) }
  );
  // Moderator and owner exemptions on the same credentials as the hold.
  const exemptViewer = galleryOwnerId(ctx) !== undefined ? ctx.user : undefined;
  // Any version id can be asked for, so the cap applies per image.
  keepCrawlerAnswerOutOfEdgeCache(ctx);
  return Object.fromEntries(
    Object.entries(shown).map(([versionId, entry]) => [
      versionId,
      {
        ...entry,
        images: filterImagesForViewer(
          entry.images.filter((image) =>
            canViewImageMedia(ctx, { nsfwLevel: image.nsfwLevel, user: { id: image.userId } })
          ),
          {
            browsingLevel: allBrowsingLevelsFlag,
            disablePoi: settings.disablePoi,
            disableMinor: settings.disableMinor,
            viewer: exemptViewer,
          }
        ),
      },
    ])
  );
};

/**
 * The images a viewer may see whole: one on a minor or SFW-only model's post, above that model's held
 * level, only the model's owner and moderators may, each in their own session or with a full key.
 */
async function withoutHeldFromViewer<T extends { postId?: number | null; nsfwLevel: number }>(
  ctx: Context,
  images: T[]
) {
  const postIds = images.map((image) => image.postId).filter(isDefined);
  if (!postIds.length || actsAsModerator(ctx)) return images;
  const held = await getHeldLevelsByPost(postIds);
  return images.filter((image) => {
    const hold = image.postId ? held.get(image.postId) : undefined;
    const viewerId = ctx.user && isSessionOrFullUserKey(ctx) ? ctx.user.id : undefined;
    return holdLeavesImage(hold, viewerId, image.nsfwLevel);
  });
}

export const getInfiniteImagesHandler = async ({
  input: requested,
  ctx,
}: {
  input: GetInfiniteImagesOutput;
  ctx: Context;
}) => {
  const { user, features, signal } = ctx;
  const eventViewer = eventViewerOf(ctx);
  // `generationDataRequiresLogin`: a signed-out viewer's feed carries no `meta`. Only a signed-out
  // answer is edge-cached here (createContext), so a signed-in answer with `meta` never reaches it.
  const { input, byRegion } = withViewerFeedSort(
    withHotSortGate(imageFeedInputForViewer(requested, ctx), features),
    {
      isModerator: actsAsModerator(ctx),
      canViewNsfw: !!features.canViewNsfw,
      showNsfw: !!user?.showNsfw,
      userId: user?.id,
    },
    'infinite',
    ctx.domain
  );
  if (byRegion && ctx.cache) {
    ctx.cache.edgeTTL = 0;
    ctx.cache.browserTTL = 0;
  }

  // The hub pages and the whole hub router are behind `userHubs`, but `hubId` is a
  // plain feed input, so `/images?hubId=N` would keep serving a hub after the flag
  // was turned back off — the feed under someone else's chrome. Refused rather than
  // ignored: silently dropping the filter serves the GLOBAL feed to a caller who
  // asked for a hub.
  if (input.hubId && !features.userHubs)
    throw throwAuthorizationError('Hubs are not available yet');

  // `publishedOnly` + `userId` routes the own-content submit pickers onto the DB
  // (see `requiresImageDbPath`), and both are plain URL params — so without this,
  // `/images?userId=<anyone>&publishedOnly=true` would pin an ARBITRARY creator's
  // feed to the raw-SQL path for any caller, logged out included. That is a wider
  // promise than the pickers need: all three only ever send `currentUser?.id`.
  //
  // Withdrawn rather than refused, because for a foreign `userId` the flag is
  // genuinely inert rather than ignored: on both the index and the DB path
  // `publishedOnly`'s only job is to suppress the carve-out that ORs in the
  // CALLER's own unpublished rows, and that arm cannot match rows already scoped
  // to somebody else. Refusing would break a URL that works today and means the
  // same thing either way. The `hubId` conflict in `getInfiniteImagesSchema` still
  // reads the un-narrowed input and so stays the stricter of the two — it refuses
  // a combination this would have served, which is the safe direction.
  const {
    hatSort,
    hatTeams,
    hatTurfMine,
    hatTurfExpired,
    hideTurfHats,
    hideWornHats,
    ...unhatted
  } = input;
  let scopedInput =
    unhatted.publishedOnly && unhatted.userId && unhatted.userId !== user?.id
      ? { ...unhatted, publishedOnly: undefined }
      : unhatted;
  // Hat Turf sorts and Show filters, for players on the main feed only; anyone else gets the feed as if
  // unasked. Not on a scoped feed (profile, model, post...): the hydrate drops a model or hub scope, and
  // the Show filters live in the shared images filter store, so a gallery would silently lose images.
  const turfEvent =
    (hatSort || hatTurfMine || hatTurfExpired || hideTurfHats || hideWornHats) &&
    features.hatTurfFeedCard &&
    features.hatTurfFeedSorts &&
    !isScopedImageFeed(scopedInput)
      ? await getHatTurfFeedEvent(user?.id)
      : null;
  const hatFeedSort = turfEvent ? hatSort : undefined;
  // The images the viewer has a live Turf hat on, or one that expired. A player is always signed in.
  const hatsOf = turfEvent && (hatTurfMine || hatTurfExpired) ? user?.id : undefined;
  // The chips are exclusive in the filters menu; sent together, the live hats win.
  const expiredHats = !hatTurfMine && !!hatTurfExpired;
  // A Hat Turf sort or the viewer's own hats (live or expired) already picks images by Turf hats, so
  // hiding them does not apply: only the worn-hat filter does.
  const hide = { turf: hatFeedSort || hatsOf ? undefined : hideTurfHats, worn: hideWornHats };
  const hideHats = turfEvent && (hide.turf || hide.worn) ? turfEvent : null;
  const withoutHidden = async <T extends { id: number }>(items: T[]) => {
    if (!hideHats) return items;
    const hidden = await turfHiddenIds(
      hideHats,
      items.map((item) => item.id),
      hide
    );
    return items.filter((item) => !hidden.has(item.id));
  };

  const requiresDbPath = requiresImageDbPath(scopedInput);

  // Use getAllImagesIndex (the feed service) when it can serve the query; otherwise
  // getAllImages (DB).
  // A hub is only expressible on the feed service: the raw-SQL path has no
  // equivalent for its any-of sources. Routing one to the DB would drop the
  // filter rather than fail, so hubs pin the feed path regardless of the feature flag.
  const ownerSeesHeld = isOwnMediaTabRead(
    scopedInput,
    credentialViews(ctx).asOwner ? user?.id : undefined
  );
  const useIndex = !!input.hubId || (features.imageIndexFeed && !requiresDbPath && !ownerSeesHeld);

  if (!useIndex) {
    imagesFeedWithoutIndexCounter.inc();
  }
  // getAllImages has no Hot order, so a DB-path page asked for Hot is served as Most Reactions and
  // says so, as a feed-service refusal does: the menu reads `servedSort` whatever the query shape.
  const hotRefused = !useIndex && scopedInput.sort === ImageSort.Hot;
  if (hotRefused) scopedInput = withoutHotSort(scopedInput);

  try {
    // A minor or SFW-only model's images are served only at its gallery's held level, and a
    // taken-down model's only to its owner, except to moderators, who must see what they may need
    // to remove.
    const [heldLevel, gallery, galleryHidden] = await Promise.all([
      actsAsModerator(ctx) ? undefined : getHeldGalleryLevel(scopedInput),
      galleryPostIdsFor(ctx, scopedInput),
      galleryHiddenImageIds(scopedInput),
    ]);
    if (!gallery) return { items: [], nextCursor: undefined };
    scopedInput = { ...scopedInput, postIds: gallery.postIds ?? undefined };
    if (heldLevel !== undefined) {
      const browsingLevel = Flags.intersection(scopedInput.browsingLevel, heldLevel);
      // The fetches read 0 as their default level, not as none, so an empty intersection is an empty page.
      if (!browsingLevel) return { items: [], nextCursor: undefined };
      scopedInput = { ...scopedInput, browsingLevel };
    }
    const dbInput = {
      user,
      ...credentialViews(ctx),
      domain: getRequestBoardDomainColor(ctx.req),
      headers: { src: 'getInfiniteImagesHandler' },
      include: [...scopedInput.include, 'tagIds' as const],
      dbTarget: features.datapacketRead ? ('datapacket' as const) : ('read' as const),
      // Signed-in answers are never edge-cached, so these decorations reach only this viewer.
      eventDecorationViewer: eventViewer,
    };

    if (turfEvent && (hatFeedSort || hatsOf)) {
      // The viewer's own hats are listed whatever they are on, videos too.
      const input = hatsOf ? { ...scopedInput, types: undefined } : scopedInput;
      // The hydrate reads an empty follow list as no filter; the feed serves it as nothing.
      if (input.followed && user && !(await getUserFollows(user.id)).length)
        return { items: [], nextCursor: undefined, source: 'turf' as const };
      const cursor = typeof input.cursor === 'string' ? input.cursor : undefined;
      const result = await fillTurfPage(
        hatsOf ? 'mine' : 'sort',
        input.limit,
        cursor,
        async (at) => {
          const read = { event: turfEvent, teams: hatTeams, cursor: at, limit: input.limit };
          const mine = hatsOf
            ? await readMyTurfPage({
                ...read,
                userId: hatsOf,
                sort: hatFeedSort,
                expired: expiredHats,
              })
            : undefined;
          const page = mine ?? (await readTurfRankPage({ ...read, sort: hatFeedSort! }));
          if (!page.ids.length) return { items: [], nextCursor: page.nextCursor };
          // Only in the viewer's own live hats: the card shows that hat's time left.
          const placedAt = expiredHats ? undefined : mine?.placedAt;
          const rows = await hydrateWithReadRescue(
            { ...feedHydrateQuery(input, page.ids), ...dbInput },
            async (query) => (await getAllImages(query)).items
          );
          // Picked by id, so held by each post's model; then back in rank order.
          const byIdRows = new Map(
            (await withoutHeldFromViewer(ctx, rows)).map((row) => [row.id, row])
          );
          const items = page.ids.flatMap((id) => {
            const row = byIdRows.get(id);
            if (!row) return [];
            return placedAt ? [{ ...row, turfPlacedAt: placedAt.get(id) }] : [row];
          });
          return { items, nextCursor: page.nextCursor };
        },
        withoutHidden
      );
      return { ...result, source: 'turf' as const };
    }

    const readPage = async (cursor: typeof scopedInput.cursor) => {
      const page = await readImagePage({ ...scopedInput, cursor });
      if (!galleryHidden) return page;
      return { ...page, items: page.items.filter((item) => !galleryHidden.has(item.id)) };
    };
    if (hideHats)
      return await fillTurfPage(
        'show',
        scopedInput.limit,
        scopedInput.cursor,
        readPage,
        withoutHidden
      );
    return await readPage(scopedInput.cursor);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }

  async function readImagePage(scopedInput: typeof unhatted) {
    // Images picked by id name no model, so each is held by its own post's model.
    const byId = !!scopedInput.imageId || !!scopedInput.ids?.length;
    if (useIndex) {
      const result = await getAllImagesIndex({
        ...scopedInput,
        user,
        ...credentialViews(ctx),
        holdExempt: actsAsModerator(ctx),
        galleryOwnerId: galleryOwnerId(ctx),
        domain: getRequestBoardDomainColor(ctx.req),
        headers: { src: 'getInfiniteImagesHandler' },
        include: [...scopedInput.include, 'tagIds'],
        dbTarget: features.datapacketRead ? 'datapacket' : 'read',
        eventDecorationViewer: eventViewer,
        signal,
        actor: buildSearchActor({
          userId: user?.id,
          ip: ctx.ip,
          userAgent: ctx.req.headers['user-agent'],
        }),
      });
      return byId ? { ...result, items: await withoutHeldFromViewer(ctx, result.items) } : result;
    } else {
      const result = await getAllImages({
        ...scopedInput,
        user,
        ...credentialViews(ctx),
        ownerSeesHeld,
        domain: getRequestBoardDomainColor(ctx.req),
        headers: { src: 'getInfiniteImagesHandler' },
        include: [...scopedInput.include, 'tagIds'],
        dbTarget: features.datapacketRead ? 'datapacket' : 'read',
        eventDecorationViewer: eventViewer,
      });
      // Name this branch too, like the index path's `source`. Stamped here rather
      // than inside getAllImages because the index result type is derived from its
      // return. No client reads it today — it is the wire contract, and the routing
      // tests assert on it to tell a DB page from an index page that returned nothing.
      return {
        ...result,
        items: byId ? await withoutHeldFromViewer(ctx, result.items) : result.items,
        source: 'db' as const,
        ...(hotRefused ? { servedSort: ImageSort.MostReactions } : {}),
      };
    }
  }
};

/** A feed scoped to a model, hub, creator, collection or picked images, not the main one. */
const isScopedImageFeed = (input: GetInfiniteImagesOutput) =>
  !!(
    input.modelId ||
    input.modelVersionId ||
    input.model3dId ||
    input.hubId ||
    input.collectionId ||
    input.postId ||
    input.postIds?.length ||
    input.userId ||
    input.username ||
    input.ids?.length ||
    input.imageId ||
    input.reviewId ||
    input.remixOfId
  );

/**
 * The wire shape of `image.getImagesAsPostsInfinite` (the Gallery). The Go feed service computes it
 * now; the procedure only forwards (image.router.ts). Written out rather than inferred because the
 * Node implementation it was inferred from is deleted: these are the fields that implementation
 * answered, and the Go service's answer decodes to the same shape.
 */
type ImagesAsPostsSourceImage = AsyncReturnType<typeof getAllImages>['items'][number];
/** One image of a post: a feed image without the fields no Gallery consumer reads. */
export type ImagesAsPostImage = Omit<
  ImagesAsPostsSourceImage,
  'meta' | 'availability' | 'acceptableMinor' | 'baseModel' | 'judgeScore'
>;
export type ImagesAsPostModel = {
  postId: number;
  pinned: boolean;
  sponsored: boolean;
  nsfwLevel: number;
  modelVersionId: ImagesAsPostsSourceImage['modelVersionId'];
  publishedAt: ImagesAsPostsSourceImage['publishedAt'];
  sortAt: ImagesAsPostsSourceImage['sortAt'];
  createdAt: Date;
  user: ImagesAsPostsSourceImage['user'];
  images: ImagesAsPostImage[];
  /** The post's whole image count, present only with lazy post images on (`images` is a slice). */
  imageCount?: number;
  review: { rating: number; details: string | null; recommended: boolean; id: number } | undefined;
};
export type ImagesAsPostsInfiniteOutput = {
  nextCursor: string | undefined;
  items: ImagesAsPostModel[];
};

export const getImageHandler = async ({ input, ctx }: { input: GetImageInput; ctx: Context }) => {
  try {
    const ownerBlockedMedia = !!ctx.features?.ownerBlockedMedia;
    // `ownerCsamMarked` is read by `ownerMediaAllowed` and is not part of the response.
    const ownerViewerId = ownerOrModeratorViewer(ctx)?.id;
    const [{ ownerCsamMarked, ...image }, eventDecorations] = await Promise.all([
      getImage({
        ...input,
        userId: ownerViewerId,
        isModerator: actsAsModerator(ctx),
        ownerSeesHeld: isSessionOrFullUserKey(ctx),
        shownReviewImageLevels: shownReviewImageLevelsFor(ctx),
        music: !!ctx.features?.music,
        ownerReviewedBlocks: ownerBlockedMedia,
        seesReportListed: seesReportListed(ctx),
        metricsGuard: {
          mode: ctx.ssr ? 'ssr' : 'fill',
          anonymous: !ctx.user,
          pageClientRead: !ctx.ssr,
        },
      }),
      // The hat the image detail draws when it is opened on its own, with no feed to seed it.
      // Safe per viewer only while image.get caches nothing per URL.
      // A hat is decoration: its lookup failing must not fail the image.
      getEventDecorationsForEntity({
        ids: [input.id],
        entity: 'Image',
        viewer: eventViewerOf(ctx),
      }).catch((error) => {
        logToAxiom({
          type: 'error',
          name: 'image-get-event-decoration',
          message: (error as Error).message,
          imageId: input.id,
        });
        return {} as Awaited<ReturnType<typeof getEventDecorationsForEntity>>;
      }),
    ]);
    // Told only to the owner, and only for a review they can already see.
    const deleteAfterReview =
      ownerViewerId === image.user.id && (await imagesPendingDeletion([image.id])).has(image.id);
    const result = {
      ...image,
      eventDecoration: eventDecorations[image.id] ?? null,
      deleteAfterReview,
    };

    if (ctx.user && !actsAsModerator(ctx)) {
      const blocked = await amIBlockedByUser({ userId: ctx.user.id, targetUserId: result.user.id });
      if (blocked) throw throwNotFoundError();
    }

    const reviewedBlocks =
      ownerBlockedMedia &&
      !actsAsModerator(ctx) &&
      !!ctx.user &&
      ctx.user.id === result.user.id &&
      isSessionOrFullUserKey(ctx) &&
      ctx.impersonatedBy == null;
    const canSeeMedia = await viewerCanSeeImageMedia(
      ctx,
      {
        nsfwLevel: result.nsfwLevel,
        userId: result.user.id,
        postId: result.postId ?? null,
        ingestion: result.ingestion,
        blockedFor: result.blockedFor,
        ownerCsamMarked,
      },
      { reviewedBlocks }
    );
    // A failed hold lookup serves the image without media rather than failing the page.
    const heldChecked = await withoutHeldFromViewer(ctx, [result]).catch((error) => {
      logToAxiom({
        type: 'error',
        name: 'image-get-held-level',
        message: (error as Error).message,
        imageId: input.id,
      });
      return [];
    });
    const servable = canSeeMedia && !!heldChecked.length;
    // The owner's notice and appeal are decided here, from the reason withheld from them below.
    const ownerBlock =
      ownerViewerId === result.user.id && result.blockedFor
        ? { appealable: isAppealableImage(result) }
        : null;
    const viewed = { ...imageForViewer(result, actsAsModerator(ctx)), ownerBlock };
    // The CDN does not serve a blocked image; the owner loads it from the owner retracted-media route.
    if (reviewedBlocks && servable && result.blockedFor != null && !ownerMediaAllowed(result))
      return { ...withoutMedia(viewed), ownerRetractedMedia: true as const };
    if (servable) return viewed;
    // A block leaves its owner the notice and the appeal, not the media or its preview.
    if (!ownerMediaAllowed(result))
      return withoutMedia({ ...viewed, hash: null, cosmetic: null, eventDecoration: null });
    return withoutMedia({ ...viewed, eventDecoration: null });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

/**
 * The image detail page's "Published with <app>" credit, for THIS viewer.
 *
 * A query of its own rather than a field on `image.get`, because the image page
 * renders from whichever payload brought the image there (a feed page, a post's
 * image list, or `image.get`), so no one image read reaches the sidebar on every
 * path. The visibility check, the media rule and the fail-open all live in
 * `readImageAppChip`; this handler only threads the request through. Its answer
 * varies by viewer, so it must never be edge-cached per URL for a signed-in user
 * (the default context already sets no edge TTL for one; an anonymous viewer is
 * always gated to `null`).
 */
export const getImagePublishedWithAppHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) =>
  readImageAppChip({
    imageId: input.id,
    ctx,
    // Fail-closed on absence: a missing host refuses a mature app.
    host: ctx.req?.headers?.host ?? '',
    // Computed outside the resolver's try, as on the post page: a pure read of
    // `ctx.features` and `ctx.user`.
    viewerBrowsingLevel: getRequestBrowsingLevel(ctx),
  });

/** An image's counts, for the image page to fill in when its own read could not answer them. */
export const getImageStatsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    const { stats, visibleSignedOut } = await getImageStats({
      ...input,
      viewer: credentialViewer(ctx) ?? undefined,
      ownerView: credentialViews(ctx).asOwner,
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
      features: ctx.features,
    });
    // The edge replays this body to every caller of the URL: keep out an image a signed-out
    // visitor cannot open, and an unknown answer, which would hide the counts for the whole TTL.
    if (ctx.cache && (!visibleSignedOut || stats.statsUnknown)) ctx.cache.skip = true;
    return stats;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export type ImageResourceModel = AsyncReturnType<typeof getImageResourcesHandler>[0];
export const getImageResourcesHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    const { resources, visibleSignedOut, variesBySignIn } = await getImageResources({
      ...input,
      viewer: credentialViewer(ctx) ?? undefined,
      ownerView: credentialViews(ctx).asOwner,
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
      features: ctx.features,
    });
    // The edge cache replays this body to every caller of the URL, signed in or not, so an image
    // only its owner or a moderator may open stays out of it. So does a .com face or a mature
    // model, whose served name depends on the viewer, and any answer while
    // `generationDataRequiresLogin` is on, which a signed-out caller is refused.
    if (
      ctx.cache &&
      (!visibleSignedOut ||
        variesBySignIn ||
        resources.some((resource) => resource.sfwName != null || resource.modelNsfw))
    )
      ctx.cache.skip = true;
    const { site, showSfwFace } = modelFaceReader(ctx);
    const served = await getServedModelNames(
      resources.map((resource) => resource.modelId as number),
      site,
      showSfwFace
    );
    return withServedResourceNames(
      // The join on Model makes both non-null.
      resources.map(({ sfwName, modelNsfw, modelId, modelName, ...resource }) => ({
        ...resource,
        modelId: modelId as number,
        modelName: modelName as string,
      })),
      served
    );
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export const getEntitiesCoverImageHandler = async ({
  input,
  ctx,
}: {
  input: GetEntitiesCoverImage;
  ctx: Context;
}) => {
  try {
    const covers = await getEntityCoverImage({
      ...input,
      include: ['tags'],
      viewer: isSessionOrFullUserKey(ctx) ? ctx.user : undefined,
      music: canSeeSongs(ctx.user ?? undefined),
      seesReportListed: seesReportListed(ctx),
      // Only signed-out responses are edge-cached (createContext), so a viewer's hats stay theirs.
      // The route must not gain edgeCacheIt/cacheIt: entities-cover-image-viewer.test.ts pins it.
      eventDecorationViewer: eventViewerOf(ctx),
    });
    // Any entity id can be asked for, so each cover is held to the request's cap like a single image.
    keepCrawlerAnswerOutOfEdgeCache(ctx);
    return covers.filter((cover) =>
      canViewImageMedia(ctx, { nsfwLevel: cover.nsfwLevel, user: { id: cover.userId } })
    );
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

// #endregion

export const getImageContestCollectionDetailsHandler = async ({
  input,
  ctx,
}: {
  input: GetByIdInput;
  ctx: Context;
}) => {
  try {
    // A scoped key is no owner here: no rejection reasons, own scores or permission bypass.
    const userId = ownerOrModeratorViewer(ctx)?.id;
    const isModerator = actsAsModerator(ctx);
    // An image the viewer may not open gets the same answer as an id with no contest entries.
    const image = await assertImageVisibleToViewer({
      id: input.id,
      userId,
      isModerator,
      music: canSeeSongs(ctx.user ?? undefined),
      ownerSeesHeld: isSessionOrFullUserKey(ctx),
    }).catch((error) => {
      if (error instanceof TRPCError && error.code === 'NOT_FOUND') return null;
      throw error;
    });
    if (!image) return { collectionItems: [], post: null };

    const collectionItems = await getImageContestCollectionDetails({
      ...input,
      userId,
      isModerator,
      imageOwnerId: image.userId,
    });
    const imageId = collectionItems?.[0]?.imageId;
    if (!imageId) return { collectionItems, post: null };

    const post = await getPostDetailByImageId({
      imageId,
      viewer: userId !== undefined ? { id: userId, isModerator } : undefined,
    });
    return { collectionItems, post };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
};

export function setVideoThumbnailController({
  input,
  ctx,
}: {
  input: SetVideoThumbnailInput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId, isModerator } = ctx.user;
    return setVideoThumbnail({ ...input, userId, isModerator });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

// This is only available for collections
export async function updateImageAcceptableMinorHandler({
  input,
  ctx,
}: {
  input: UpdateImageAcceptableMinorInput;
  ctx: ProtectedContext;
}) {
  try {
    const { collectionId } = input;
    const { id: userId, isModerator } = ctx.user;

    const permissions = await getUserCollectionPermissionsById({
      id: collectionId,
      userId,
      isModerator,
    });
    if (!permissions.manage) throw throwAuthorizationError();

    if (!isModerator) {
      // A contest entry its own image's owner submitted, judged by someone else.
      const item = await dbRead.collectionItem.findFirst({
        where: {
          collectionId,
          imageId: input.id,
          status: { not: CollectionItemStatus.REJECTED },
          collection: { mode: CollectionMode.Contest },
        },
        select: { addedById: true, image: { select: { userId: true } } },
      });
      if (!item?.addedById || item.addedById !== item.image?.userId || item.addedById === userId)
        throw throwAuthorizationError();
      // Refused as any other entry the manager may not rule on: the reason is not theirs to see.
      if (input.acceptableMinor)
        await assertMayLoosenImagesAs([input.id], { isModerator: false, csamReview: false });
    }

    const image = await updateImageAcceptableMinor({
      ...input,
      csamReview: !!ctx.features?.csamReports,
      isModerator: !!isModerator,
    });
    return image;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

export async function handleUpdateImageNsfwLevel({
  input,
  ctx,
}: {
  input: UpdateImageNsfwLevelOutput;
  ctx: ProtectedContext;
}) {
  try {
    const { id: userId, isModerator } = ctx.user;
    // The vote below is still recorded, so Knights and moderators still review a raise.
    const applied =
      !isModerator &&
      (await raiseOwnImageNsfwLevel({ id: input.id, nsfwLevel: input.nsfwLevel, userId }));
    const updatedNsfwLevel = await updateImageNsfwLevel({
      ...input,
      userId,
      isModerator,
      csamReview: !!ctx.features?.csamReports,
    });

    return { nsfwLevel: updatedNsfwLevel, applied: isModerator || applied };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    else throw throwDbError(error);
  }
}

/** Items match image.getInfinite's shape. */
export async function getOwnScanFailuresHandler({
  input,
  ctx,
}: {
  input: GetOwnScanFailuresInput;
  ctx: ProtectedContext;
}) {
  const views = credentialViews(ctx);
  // Unrated media is only ever served with the owner's view, so a narrower key reads none.
  if (!views.asOwner) return { items: [], nextCursor: undefined, count: 0 };

  const page = await getOwnScanFailurePage(kyselyRead, { userId: ctx.user.id, ...input });
  if (!page.items.length) return { ...page, items: [] };

  const ids = page.items.map((item) => item.id);
  const { items } = await getAllImages({
    ...getInfiniteImagesSchema.parse({
      ids,
      limit: ids.length,
      sort: ImageSort.Newest,
      period: MetricTimeframe.AllTime,
      types: [input.type],
      pending: true,
      include: ['cosmetics'],
    }),
    user: ctx.user,
    ...views,
    domain: getRequestBoardDomainColor(ctx.req),
    headers: { src: 'getOwnScanFailuresHandler' },
  });
  const byId = new Map(items.map((item) => [item.id, item]));
  return {
    ...page,
    items: page.items.flatMap(({ id, scanFailure, scanReason }) => {
      const item = byId.get(id);
      return item ? [{ ...item, scanFailure, scanReason }] : [];
    }),
  };
}
