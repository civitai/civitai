import { usageLimits } from '~/shared/constants/usage-limits';
import { timeSemanticSearch } from '~/server/metrics/semantic-search.metrics';
import { getSimilarImagesSchema } from '~/server/schema/semantic-image-search.schema';
import { searchSimilarImages } from '~/server/services/semantic-image-search.service';
import { getRequestBoardDomainColor } from '~/server/utils/server-domain';
import {
  assertGenerationDataAccess,
  toPublicProcessData,
} from '~/server/utils/generation-data-access';
import { generationDataSignInRequired } from '~/shared/utils/generation-data-access';
import { TRPCError } from '@trpc/server';
import {
  credentialViews,
  isSessionOrFullUserKey,
  ownerOrModeratorViewer,
} from '~/server/auth/full-user-credential';
import { canSeeSongs } from '~/server/services/image-visibility.service';
import { getSongPeaks } from '~/server/services/song-peaks.service';
import * as z from 'zod';
import { CacheTTL } from '~/server/common/constants';
import {
  deleteImageHandler,
  getImagesForModelVersionHandler,
  handleUpdateImageNsfwLevel,
  moderateImageHandler,
  setTosViolationHandler,
  removeSongCoverHandler,
  setVideoThumbnailController,
  updateImageAcceptableMinorHandler,
} from '~/server/controllers/image.controller';
import { dbRead } from '~/server/db/client';
import { kyselyRead } from '~/server/db/kyselyDb';
import { getSongCoverForRemoval } from '~/server/services/song-cover-removal.service';
import { getByIdSchema } from '~/server/schema/base.schema';
import {
  addImageTechniques,
  addImageTools,
  get404Images,
  getImageDetail,
  getImageGenerationData,
  getImagesByUserIdForModeration,
  getMyImages,
  getSongPlayCounts,
  removeImageResource,
  removeImageTechniques,
  removeImageTools,
  reportCsamImages,
  toggleImageFlag,
  updateImageTechniques,
  updateImageTools,
  refreshImageResources,
} from '~/server/services/image.service';
import { getSongCoversForPlayer, setSongCover } from '~/server/services/post.service';
import { rerateSong } from '~/server/services/image-scan-pipeline';
import { getSongGenreTagIds } from '~/server/services/song-genre.service';
import { getRisingSongIds } from '~/server/services/song-rising.service';
import { searchSongs } from '~/server/services/song-search.service';
import { searchSongsAsYouTypeSchema, searchSongsSchema } from '~/server/schema/song-search.schema';
import type { MediaCredentialViewer } from '~/server/utils/image-media-visibility';
import { refuseProfaneSearch } from '~/server/utils/refuse-profane-search';
import { getSongLyrics } from '~/server/services/track-lyrics.service';
import { rescanImageById } from '~/server/services/image-rescan.service';
import { rescanOwnScanFailure } from '~/server/services/image-scan-failures.service';
import {
  isFlagProtected,
  isModeratorView,
  middleware,
  guardedProcedure,
  heavyProcedure,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
  verifiedProcedure,
} from '~/server/trpc';
import { requestServableLevels } from '~/server/utils/browsing-level';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import {
  handleLogError,
  throwAuthorizationError,
  throwBadRequestError,
} from '~/server/utils/errorHandling';
import { assertNotImpersonating } from '~/server/auth/refuse-while-impersonating';
import { getAllowedAccountTypes } from '~/server/utils/buzz-helpers';
import { getApprovedImageAppeal } from '~/server/services/image-removal-hold.service';
import { canAppealOwnImage } from '~/server/services/report.service';
import {
  getOwnerMinorReviewState,
  ownerFlagImageMinor,
  requestImageMinorReview,
  requestPaidImageMinorReview,
} from '~/server/services/image-owner-minor.service';
import { MINOR_REVIEW_UNAVAILABLE } from '~/shared/constants/minor-review.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import {
  getEntitiesCoverImageHandler,
  getImageContestCollectionDetailsHandler,
  getImageHandler,
  getImagePublishedWithAppHandler,
  getImageResourcesHandler,
  getImageStatsHandler,
  getInfiniteImagesHandler,
  getOwnScanFailuresHandler,
} from './../controllers/image.controller';
import type { ImagesAsPostsInfiniteOutput } from '~/server/controllers/image.controller';
import { callFeedGoForwardTrpc } from '~/server/trpc/feed-go-forwarder';
import { withoutHotSort } from '~/server/utils/image-hot-sort';
import { withViewerFeedSort } from '~/server/utils/image-feed-sort';
import type { ImageSort } from '~/server/common/enums';
import { withSharedFeedUsers } from '~/server/utils/feed-shared-users';
import {
  cacheIt,
  edgeCacheIt,
  noEdgeCacheWhen,
  ownerViewOnly,
  rateLimit,
} from './../middleware.trpc';
import {
  IMAGE_404_CACHE_TAG,
  imageResourcesEdgeTag,
} from '~/server/services/image-visibility-invalidation.service';
import {
  addOrRemoveImageTechniquesSchema,
  addOrRemoveImageToolsSchema,
  getEntitiesCoverImage,
  getImageSchema,
  getInfiniteImagesSchema,
  getMyImagesInput,
  getOwnScanFailuresSchema,
  isViewerScopedImageFeed,
  isViewerScopedInfiniteFeed,
  imageModerationSchema,
  removeImageResourceSchema,
  reportCsamImagesSchema,
  getSongCoversSchema,
  setSongCoverSchema,
  setTosViolationSchema,
  setVideoThumbnailSchema,
  toggleImageFlagSchema,
  ownerFlagMinorRateLimits,
  requestMinorReviewRateLimits,
  requestPaidMinorReviewSchema,
  updateImageAcceptableMinorRateLimits,
  updateImageAcceptableMinorSchema,
  updateImageNsfwLevelSchema,
  updateImageTechniqueSchema,
  updateImageToolsSchema,
} from './../schema/image.schema';

const isOwnerOrModerator = middleware(async ({ ctx, next, input = {} }) => {
  if (!ctx.user) throw throwAuthorizationError();

  const { id } = input as { id: number };

  const userId = ctx.user.id;
  let ownerId = userId;
  if (id) {
    const isModerator = ctx?.user?.isModerator;
    ownerId =
      (await dbRead.image.findUnique({ where: { id }, select: { userId: true } }))?.userId ?? 0;
    if (!isModerator) {
      if (ownerId !== userId) throw throwAuthorizationError();
    }
  }

  return next({
    ctx: {
      // infers the `user` as non-nullable
      user: ctx.user,
      ownerId,
    },
  });
});

const songSearchViewer = (ctx: MediaCredentialViewer) => ({
  features: ctx.features,
  user: ctx.user,
  ownerView: credentialViews(ctx).asOwner,
  servableLevels: requestServableLevels(ctx),
});

// TODO.cleanup - remove unused router methods
export const imageRouter = router({
  // The image page's Similar tab. Its own gate, rate-limit count and timer, so it widens on one flag
  // and its numbers are its own; the search and its per-image candidate cache are the search page's.
  // No `track.search` row: a tab open is not a search someone typed.
  getSimilar: publicProcedure
    .use(timeSemanticSearch('image-similar'))
    .use(isFlagProtected('imageDetailSidebarV2'))
    // Moderators only until the search owner signs off on its load; remove this check then.
    .use(isModeratorView)
    .use(rateLimit(usageLimits('search.semantic-signed-out', 'search.semantic')))
    .input(getSimilarImagesSchema)
    .query(({ input, ctx }) =>
      searchSimilarImages({
        ...input,
        user: ctx.user,
        ...credentialViews(ctx),
        domain: getRequestBoardDomainColor(ctx.req),
      })
    ),
  moderate: moderatorProcedure.input(imageModerationSchema).mutation(moderateImageHandler),
  delete: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaDelete })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    .mutation(deleteImageHandler),
  setTosViolation: moderatorProcedure.input(setTosViolationSchema).mutation(setTosViolationHandler),
  /** "Remove cover" on a song: `id` is the song's; only its own cover is removed. */
  removeSongCover: moderatorProcedure.input(setTosViolationSchema).mutation(removeSongCoverHandler),
  /** The song's own cover, while there is one to remove, and whether it is held (refused). */
  getSongCoverRemoval: moderatorProcedure
    .input(getByIdSchema)
    .query(({ input }) => getSongCoverForRemoval(kyselyRead, input.id)),
  getApprovedAppeal: moderatorProcedure
    .input(getByIdSchema)
    .query(({ input }) => getApprovedImageAppeal(input.id)),
  getDetail: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(async ({ input, ctx }) => {
      const detail = await getImageDetail({
        ...input,
        userId: ownerOrModeratorViewer(ctx)?.id,
        isModerator: actsAsModerator(ctx),
        ownerSeesHeld: isSessionOrFullUserKey(ctx),
        music: canSeeSongs(ctx.user ?? undefined),
      });
      // One return type either way, with `resources` absent when withheld.
      const { resources, ...rest } = detail;
      const answer: typeof rest & { resources?: typeof resources } = generationDataSignInRequired({
        signedIn: !!ctx.user,
        features: ctx.features,
      })
        ? rest
        : { ...rest, resources };
      return answer;
    }),
  /**
   * @ported-to-go feed-go · status: shadow · see ports/manifest.json (id: image.getInfinite).
   * Changing this behaviour? Update apps/feed-go/internal/server/server.go, apps/feed-go/internal/feed/infinite.go in the same PR; CI lists every port a PR touches.
   * Generated by `node scripts/ports/generate.mjs` from ports/manifest.json: edit the manifest, not this block.
   */
  getInfinite: heavyProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getInfiniteImagesSchema)
    .use(noEdgeCacheWhen(isViewerScopedInfiniteFeed))
    // One `user` object per creator on the wire (`image-feed-shared-users`, dark). Here rather
    // than in the handler, which `civitai-embed` also calls directly.
    .query(async (opts) => withSharedFeedUsers(await getInfiniteImagesHandler(opts))),
  /** The caller's own media whose scan failed. */
  getOwnScanFailures: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getOwnScanFailuresSchema)
    .query(getOwnScanFailuresHandler),
  /** The caller's rescan of their own media whose scan failed. */
  rescanOwnScanFailure: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(getByIdSchema)
    .mutation(({ input, ctx }) => rescanOwnScanFailure({ id: input.id, userId: ctx.user.id })),
  getImagesForModelVersion: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getImagesForModelVersionHandler),
  /**
   * @ported-to-go feed-go · status: ramp · see ports/manifest.json (id: image.getImagesAsPostsInfinite).
   * Changing this behaviour? Update apps/feed-go/internal/server/server.go, apps/feed-go/internal/feed/posts.go in the same PR; CI lists every port a PR touches.
   * Generated by `node scripts/ports/generate.mjs` from ports/manifest.json: edit the manifest, not this block.
   */
  getImagesAsPostsInfinite: heavyProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getInfiniteImagesSchema)
    .use(noEdgeCacheWhen(isViewerScopedImageFeed))
    // The Go feed service computes the Gallery; Node's implementation is deleted. A caller that still
    // reaches this app (a batched call, a page's in-process SSR call, an API host) is forwarded to the
    // Go service's public route with the no-hand-back header (feed-go-forwarder.ts): its answer, its
    // own error, or SERVICE_UNAVAILABLE, never NOT_FOUND. The input is validated here as before, but
    // forwarded as the caller sent it: the Go service parses it with this schema's rules itself.
    // Except Hot, which the Go service does not serve on the Gallery: it goes as Most Reactions. A
    // sort the viewer's menu withholds goes as the menu serves it (feed-go applies the same rule).
    .use(async ({ ctx, next, getRawInput }) => {
      const raw = withoutHotSort(await getRawInput());
      if (!raw || typeof raw !== 'object') return next({ ctx: { forwardInput: raw } });
      const { input: forwardInput, byRegion } = withViewerFeedSort(
        raw as { sort?: ImageSort },
        {
          isModerator: actsAsModerator(ctx),
          canViewNsfw: !!ctx.features.canViewNsfw,
          showNsfw: !!ctx.user?.showNsfw,
          userId: ctx.user?.id,
        },
        'modelImages',
        ctx.domain
      );
      if (byRegion && ctx.cache) {
        ctx.cache.edgeTTL = 0;
        ctx.cache.browserTTL = 0;
      }
      return next({ ctx: { forwardInput } });
    })
    .query(
      ({ ctx }) =>
        callFeedGoForwardTrpc({
          procedure: 'image.getImagesAsPostsInfinite',
          input: ctx.forwardInput,
          // A page's SSR request carries no parsed query: forward it with none.
          req: { headers: ctx.req.headers, query: ctx.req.query ?? {} },
        }) as Promise<ImagesAsPostsInfiniteOutput>
    ),
  get: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getImageSchema)
    .query(getImageHandler),
  // `image.get`'s `stats` alone, which the image page fetches when its own came back unknown.
  getStats: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(getImageStatsHandler),
  // The image page's "Published with <app>" credit. Per viewer (store-scope gated), so
  // deliberately NO `edgeCacheIt` — see `getImagePublishedWithAppHandler`.
  getPublishedWithApp: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getImagePublishedWithAppHandler),
  getResources: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .use(
      edgeCacheIt({
        ttl: CacheTTL.sm,
        tags: (input: { id: number }) => [imageResourcesEdgeTag(input.id)],
      })
    )
    .query(getImageResourcesHandler),
  removeResource: moderatorProcedure.input(removeImageResourceSchema).mutation(({ input, ctx }) =>
    removeImageResource({
      ...input,
      userId: ctx.user.id,
      isModerator: !!ctx.user.isModerator,
      via: 'image.removeResource',
    })
  ),
  rescan: moderatorProcedure
    .input(getByIdSchema)
    .mutation(({ input, ctx }) =>
      rescanImageById({ ...input, csamReview: !!ctx.features?.csamReports })
    ),
  getEntitiesCoverImage: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getEntitiesCoverImage)
    .query(getEntitiesCoverImageHandler),
  get404Images: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    // invalidateImageVisibilityCaches purges both by tag. The key's version drops entries cached
    // before they carried the tag, and (v5) before the alt text stopped being a prompt.
    .use(edgeCacheIt({ ttl: CacheTTL.day, tags: () => [IMAGE_404_CACHE_TAG] }))
    .use(
      cacheIt({
        key: 'image:get404Images:v5',
        ttl: CacheTTL.day,
        tags: () => [IMAGE_404_CACHE_TAG],
      })
    )
    .query(() => get404Images()),
  reportCsamImages: moderatorProcedure
    .input(reportCsamImagesSchema)
    .mutation(({ input, ctx }) => reportCsamImages({ ...input, user: ctx.user, ip: ctx.ip })),
  updateImageNsfwLevel: protectedProcedure
    .meta({ requiredScope: TokenScope.Full })
    .input(updateImageNsfwLevelSchema)
    .mutation(handleUpdateImageNsfwLevel),
  getGenerationData: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    // TODO: Add edgeCacheIt back after fixing the cache invalidation.
    // .use(
    //   edgeCacheIt({
    //     ttl: CacheTTL.day, // Cache is purged on remove resource
    //     tags: (i) => ['image-generation-data', `image-generation-data-${i.id}`],
    //   })
    // )
    .query(({ input, ctx }) => {
      assertGenerationDataAccess(ctx);
      return getImageGenerationData({ id: input.id, viewer: ctx });
    }),

  // The tools, techniques, external source and remix sources of an image, for every viewer: what a
  // signed-out viewer still sees while `generationDataRequiresLogin` withholds the rest.
  getPublicProcessData: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    // Projected from the full read for the same viewer, so every visibility rule it applies holds.
    .query(async ({ input, ctx }) =>
      toPublicProcessData(await getImageGenerationData({ id: input.id, viewer: ctx }))
    ),

  // #region [tools]
  addTools: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addOrRemoveImageToolsSchema)
    .mutation(({ input, ctx }) => addImageTools({ ...input, user: ctx.user })),
  removeTools: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addOrRemoveImageToolsSchema)
    .mutation(({ input, ctx }) => removeImageTools({ ...input, user: ctx.user })),
  updateTools: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(updateImageToolsSchema)
    .mutation(({ input, ctx }) => updateImageTools({ ...input, user: ctx.user })),
  // #endregion

  // #region [techniques]
  addTechniques: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addOrRemoveImageTechniquesSchema)
    .mutation(({ input, ctx }) => addImageTechniques({ ...input, user: ctx.user })),
  removeTechniques: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(addOrRemoveImageTechniquesSchema)
    .mutation(({ input, ctx }) => removeImageTechniques({ ...input, user: ctx.user })),
  updateTechniques: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(updateImageTechniqueSchema)
    .mutation(({ input, ctx }) => updateImageTechniques({ ...input, user: ctx.user })),
  // #endregion

  // #region [collections]
  getContestCollectionDetails: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(getImageContestCollectionDetailsHandler),
  // #endregion

  // #region [moderation]
  getImagesByUserIdForModeration: moderatorProcedure
    .input(
      z.object({
        userId: z.number(),
        captureImageIds: z.number().int().array().max(500).optional(),
      })
    )
    .query(({ input }) => getImagesByUserIdForModeration(input.userId, input.captureImageIds)),

  // #endregion

  // #region [thumbnail]
  setThumbnail: verifiedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(setVideoThumbnailSchema)
    .mutation(setVideoThumbnailController),
  // #endregion

  setSongCover: guardedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(setSongCoverSchema)
    .use(isOwnerOrModerator)
    .mutation(async ({ input, ctx }) => {
      const result = await setSongCover({
        ...input,
        user: ctx.user,
        asModerator: actsAsModerator(ctx),
      });
      // A reused cover row that was already scanned gets no new scan verdict to re-rate the song.
      await rerateSong(input.id).catch(handleLogError);
      return result;
    }),
  // Per viewer (visibility, domain level and the music flag), so no `edgeCacheIt`.
  getSongCovers: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getSongCoversSchema)
    // Chunks of 100 ids: one read per chunk plus one per player song.
    .use(rateLimit(usageLimits('music.reads')))
    .query(({ input, ctx }) => getSongCoversForPlayer({ ...input, ctx })),
  // Per viewer (visibility and the music flag), so no edgeCacheIt.
  getSongPlays: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getSongCoversSchema)
    .use(rateLimit(usageLimits('music.reads')))
    .query(({ input, ctx }) =>
      getSongPlayCounts({
        ids: input.ids,
        features: ctx.features,
        user: ctx.user,
        ownerView: credentialViews(ctx).asOwner,
      })
    ),
  // Per viewer (visibility and the music flag), so no edgeCacheIt.
  getSongPeaks: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .use(rateLimit(usageLimits('music.reads')))
    .query(({ input, ctx }) =>
      getSongPeaks({
        id: input.id,
        viewer: { features: ctx.features, user: ctx.user, ownerView: credentialViews(ctx).asOwner },
      })
    ),
  // Per viewer (visibility and the music flag), so no edgeCacheIt.
  getRisingSongs: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(rateLimit(usageLimits('music.reads')))
    .query(({ ctx }) =>
      getRisingSongIds({
        features: ctx.features,
        user: ctx.user,
        ownerView: credentialViews(ctx).asOwner,
      })
    ),
  // Per viewer (the music flag, and the owner's own songs without it), so no edgeCacheIt.
  searchSongs: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(searchSongsSchema)
    .use(rateLimit(usageLimits('music.search')))
    .use(refuseProfaneSearch)
    .query(({ input, ctx }) =>
      searchSongs({
        input,
        ...songSearchViewer(ctx),
        isGreen: !!ctx.features.isGreen,
        track: ctx.track,
      })
    ),
  // The search bar's keystroke search; text matches only.
  searchSongsAsYouType: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(searchSongsAsYouTypeSchema)
    .use(rateLimit(usageLimits('music.search-as-you-type')))
    .use(refuseProfaneSearch)
    .query(({ input, ctx }) =>
      searchSongs({
        input: searchSongsSchema.parse({ ...input, sort: 'relevance' }),
        ...songSearchViewer(ctx),
        textOnly: true,
        songCovers: (ids) => getSongCoversForPlayer({ ids, ctx }),
      })
    ),
  // Per viewer (the music flag), so no `edgeCacheIt`.
  getSongGenreTags: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(({ ctx }) => getSongGenreTagIds(ctx)),
  // Per viewer (visibility and the music flag), so no `edgeCacheIt`.
  getSongLyrics: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .use(rateLimit(usageLimits('music.reads')))
    .query(({ input, ctx }) => getSongLyrics({ id: input.id, ctx })),

  updateAccetableMinor: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(updateImageAcceptableMinorSchema)
    .use(rateLimit(updateImageAcceptableMinorRateLimits))
    .mutation(updateImageAcceptableMinorHandler),
  getMyImages: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getMyImagesInput)
    .query(({ input, ctx }) => {
      // FORBIDDEN, not an empty list: an empty library would read to an app as "no images".
      if (!credentialViews(ctx).asOwner)
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Listing your own images needs a signed-in session or a full-access API key',
        });
      return getMyImages({
        ...input,
        userId: ctx.user.id,
        servableLevels: requestServableLevels(ctx),
      });
    }),
  getAppealState: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(getByIdSchema)
    .query(async ({ input, ctx }) => {
      const userId = ownerOrModeratorViewer(ctx)?.id;
      return { canAppeal: !!userId && (await canAppealOwnImage({ imageId: input.id, userId })) };
    }),
  toggleImageFlag: moderatorProcedure.input(toggleImageFlagSchema).mutation(({ input, ctx }) =>
    toggleImageFlag({
      ...input,
      csamReview: !!ctx.features?.csamReports,
      moderatorId: ctx.user.id,
    })
  ),
  ownerFlagMinor: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(getByIdSchema)
    .use(rateLimit(ownerFlagMinorRateLimits, undefined, { onlyCountSuccess: true }))
    .mutation(({ input, ctx }) =>
      ownerFlagImageMinor({ imageId: input.id, userId: ctx.user.id, limitSubject: ctx.user })
    ),
  requestMinorReview: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(getByIdSchema)
    .use(rateLimit(requestMinorReviewRateLimits, undefined, { onlyCountSuccess: true }))
    .mutation(({ input, ctx }) =>
      requestImageMinorReview({ imageId: input.id, userId: ctx.user.id, limitSubject: ctx.user })
    ),
  // Past the free daily requests, at the appeal fee. Its own procedure: the free one's rate limit
  // counts free requests only. The paid cap is counted by the service, under the owner's lock.
  requestPaidMinorReview: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    // Spends the owner's Buzz, like an appeal: gated as the owner's own view (`ownerViewOnly`).
    .use(ownerViewOnly)
    .input(requestPaidMinorReviewSchema)
    .mutation(({ input, ctx }) => {
      // The owner's own act: a moderator acting as them spends none of their Buzz.
      assertNotImpersonating(ctx);
      if (!ctx.features.paidMinorReviewRequests)
        throw throwBadRequestError(MINOR_REVIEW_UNAVAILABLE);
      return requestPaidImageMinorReview({
        imageId: input.id,
        userId: ctx.user.id,
        buzzType: getAllowedAccountTypes(ctx.features)[0],
        idempotencyKey: input.idempotencyKey,
        limitSubject: ctx.user,
      });
    }),
  getOwnerMinorReviewState: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(ownerViewOnly)
    .input(getByIdSchema)
    .query(({ input, ctx }) =>
      getOwnerMinorReviewState({
        imageId: input.id,
        userId: ctx.user.id,
        paidEnabled: !!ctx.features.paidMinorReviewRequests,
        limitSubject: ctx.user,
      })
    ),
  refreshImageResources: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaWrite })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    .mutation(({ input }) => refreshImageResources(input.id)),
});
