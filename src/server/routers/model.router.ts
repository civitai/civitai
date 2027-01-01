import { usageLimits } from '~/shared/constants/usage-limits';
import { CacheTTL } from '~/server/common/constants';
import * as z from 'zod';
import { getActiveSalesSchema } from '~/server/schema/model-sale.schema';
import { getActiveSalesForModels } from '~/server/services/paid-access.service';
import { env } from '~/env/server';
import {
  changeModelModifierHandler,
  copyGalleryBrowsingLevelHandler,
  declineReviewHandler,
  deleteModelHandler,
  findResourcesToAssociateHandler,
  getAssociatedResourcesCardDataHandler,
  getAvailableTrainingModelsHandler,
  getDownloadCommandHandler,
  getModelByHashesHandler,
  getModelCollectionShowcaseHandler,
  getModelDetailsForReviewHandler,
  getModelGallerySettingsHandler,
  getModelHandler,
  getModelOwnerHandler,
  getModelReportDetailsHandler,
  getModelsLandingHandler,
  getForYouShelfHandler,
  getRecentShelfHandler,
  getModelsPagedSimpleHandler,
  getModelTemplateFieldsHandler,
  getModelTemplateFromBountyHandler,
  getModelVersionsHandler,
  getMyDraftModelsHandler,
  getMyTrainingModelsHandler,
  getSimpleModelsInfiniteHandler,
  privateModelFromTrainingHandler,
  publishModelHandler,
  publishPrivateModelHandler,
  reorderModelVersionsHandler,
  requestReviewHandler,
  restoreModelHandler,
  setModelCollectionShowcaseHandler,
  setModelMinorHandler,
  setModelPoiHandler,
  setModelSfwOnlyHandler,
  toggleCheckpointCoverageHandler,
  toggleGalleryPostHiddenHandler,
  toggleModelLockHandler,
  unpublishModelHandler,
  updateGallerySettingsHandler,
  upsertModelHandler,
} from '~/server/controllers/model.controller';
import type { ModelsInfiniteOutput } from '~/server/controllers/model.controller';
import { callFeedGoForwardTrpc } from '~/server/trpc/feed-go-forwarder';
import { dbRead } from '~/server/db/client';
import {
  cacheIt,
  edgeCacheIt,
  edgeCacheSignedOutOnly,
  rateLimit,
  resolveHiddenPreferenceExclusions,
} from '~/server/middleware.trpc';
import { associatedResourcesReadersOf } from '~/server/utils/article-region';
import { keepAnswerOutOfEdgeCache } from '~/server/utils/image-media-visibility';
import { getAllQuerySchema, getByIdSchema } from '~/server/schema/base.schema';
import type { EarlyAccessRefundSummary } from '~/server/services/model-early-access-refund.service';
import { toEarlyAccessRefundSummary } from '~/server/services/model-early-access-refund.service';
import type { GetAllModelsOutput } from '~/server/schema/model.schema';
import {
  changeModelModifierSchema,
  checkSfwFaceSchema,
  draftSfwFaceSchema,
  copyGallerySettingsSchema,
  declineReviewSchema,
  deleteModelSchema,
  findResourcesToAssociateSchema,
  getAllModelsSchema,
  getAssociatedResourcesSchema,
  getDownloadSchema,
  getModelByIdSchema,
  getModelsWithCategoriesSchema,
  getModelTemplateFieldsSchema,
  getModelVersionsSchema,
  getResourceSelectSchema,
  getMyTrainingModelsSchema,
  getSimpleModelsInfiniteSchema,
  limitOnly,
  migrateResourceToCollectionSchema,
  modelByHashesInput,
  modelUpsertSchema,
  privateModelFromTrainingSchema,
  publishModelSchema,
  publishPrivateModelSchema,
  reorderModelVersionsSchema,
  setAssociatedResourcesSchema,
  setModelCollectionShowcaseSchema,
  setModelMinorSchema,
  setModelPoiSchema,
  setModelSfwOnlySchema,
  setModelOfficialSchema,
  setModelsCategorySchema,
  toggleCheckpointCoverageSchema,
  toggleGalleryPostHiddenSchema,
  toggleModelLockSchema,
  unpublishModelSchema,
  updateGallerySettingsSchema,
  upsertCreatorGalleryHiddenUserSchema,
  removeCreatorGalleryHiddenUserSchema,
  getAllModelsInputSchema,
  modelsLandingShelfSchema,
  recentModelsShelfSchema,
  getModelViewerStateSchema,
} from '~/server/schema/model.schema';
import {
  addCreatorGalleryHiddenUser,
  getCreatorGalleryHiddenUsers,
  removeCreatorGalleryHiddenUser,
  updateCreatorGalleryHiddenUserNote,
} from '~/server/services/creator-gallery-hidden-users.service';
import {
  getAllModelsWithCategories,
  getAssociatedResourcesSimple,
  getAvailableModelsByUserId,
  getFeaturedModels,
  getRecentlyBid,
  getRecentlyManuallyAdded,
  getRecentlyRecommended,
  getModelEarlyAccessRefundRequirement,
  getSimpleModelWithVersions,
  migrateResourceToCollection,
  setAssociatedResources,
  setModelOfficial,
  setModelsCategory,
  toggleCannotPromote,
  toggleLockComments,
} from '~/server/services/model.service';
import { getResourceSelectModels } from '~/server/services/resource-select.service';
import { getModelViewerStateHandler } from '~/server/controllers/model-viewer-state.controller';
import { rescanModel } from '~/server/services/model-file-scan.service';
import { getCoverCandidates } from '~/server/services/model-cover.service';
import { checkSfwFace, draftSfwFace } from '~/server/services/model-sfw-face.service';
import {
  guardedProcedure,
  middleware,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
} from '~/server/trpc';
import { throwAuthorizationError, throwNotFoundError } from '~/server/utils/errorHandling';
import { ownerOnlyFileUrls, withoutFileUrls } from '~/server/utils/owner-only-file-urls';
import {
  trainingDataOwnerView,
  trainingDataPublicView,
  lockedVersion,
  withoutEpochUrls,
} from '~/server/services/training-data-restricted.service';
import { isModelDeletedOrTakenDown } from '~/server/utils/model-withheld';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import type { AssociatedModelAddons } from '~/server/services/associated-model-visibility';
import type { Context } from '~/server/createContext';
import { getBrowsingSettingAddons } from '~/server/services/system-cache';
import { requestServableLevels, modelFaceReader } from '~/server/utils/browsing-level';
import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { resolveStrictestAddons } from '~/shared/constants/browsing-settings-addons';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { readModelPoiAndOwnerViaKysely } from '~/server/services/hot-reads-6.reads';
import { TokenScope } from '~/shared/constants/token-scope.constants';

/** 404s a lookup of a model the viewer may not see. `pick` reads the model id from the input. */
const modelVisibleToViewer = (pick: (input: any) => number | undefined) =>
  middleware(async ({ ctx, next, input }) => {
    const id = pick(input ?? {});
    if (id && !ctx.user?.isModerator) {
      const model = await readModelPoiAndOwnerViaKysely((await loadKyselyDb()).kyselyRead, id);
      if (model && !canViewPoiModel(model.poi, model.userId, ownerOrModeratorViewer(ctx)))
        throw throwNotFoundError();
    }
    return next();
  });
const modelByIdVisible = modelVisibleToViewer((input) => input.id);
const associationSourceVisible = modelVisibleToViewer((input) => input.fromId);

const isOwnerOrModerator = middleware(async ({ ctx, next, input = {} }) => {
  if (!ctx.user) throw throwAuthorizationError();

  const { id } = input as { id: number };

  const userId = ctx.user.id;
  const isModerator = ctx?.user?.isModerator;
  if (!isModerator && !!id) {
    const ownerId = (await dbRead.model.findUnique({ where: { id }, select: { userId: true } }))
      ?.userId;
    if (ownerId !== userId) throw throwAuthorizationError();
  }

  return next({
    ctx: {
      // infers the `user` as non-nullable
      user: ctx.user,
    },
  });
});

/**
 * Marks `getAll` un-edge-cacheable when its response would be caller-dependent.
 *
 * Runs UPSTREAM of `edgeCacheIt` deliberately, and that is the only position that
 * works: `edgeCacheIt` reads `ctx.cache.skip` to compute the TTL *before* it calls
 * the resolver, so a resolver (or controller) assigning `ctx.cache.skip` is inert.
 * See the comment in `system.router.ts`.
 *
 * 🔴 `!!ctx.user` is DEFENCE IN DEPTH — today it changes no response header, and it
 * is worth keeping anyway. Both halves of that matter, so do not "simplify" either.
 *
 * Why it is inert today: `responseMeta` (`src/pages/api/trpc/[trpc].ts`) is handed
 * the ROOT context (`ctxManager.valueOrUndefined()`), while tRPC's `next({ ctx })`
 * builds a NEW object for downstream (`{ ...opts.ctx, ...nextOpts.ctx }`). The
 * `cache: { ...ctx.cache }` below is therefore a COPY, and `edgeCacheIt`'s
 * `ctx.cache.edgeTTL = reqTTL` lands on that copy — never on the object the header
 * is computed from. So the header already comes from `createContext`'s defaults,
 * which are 0 for a session. `model.getAll` is the ONLY production router that
 * replaces `ctx.cache`, i.e. the only one immune this way, and it is immune by
 * accident rather than by design.
 *
 * Why it stays: that accident is one refactor deep. Anyone who drops the spread —
 * an obvious tidy-up, since copying looks pointless — hands `edgeCacheIt` the root
 * object and this procedure starts emitting `public, s-maxage=60` on responses
 * computed for a specific caller. This flag makes the outcome correct either way.
 * `model.router.edge-cache-chain.test.ts` pins both properties; removing the spread
 * or reordering the two `.use()` calls fails it.
 *
 * The response really is caller-dependent: the Go feed service computes it (Node's
 * implementation is deleted; the procedure forwards there) as Node's
 * `getModelsWithImagesAndModelVersions` did, branching on the moderator role when
 * filtering by status and on the owner for owner-only fields, and leading a flagged
 * viewer's Hot feed with their personal lead. None of that is expressible in an edge
 * cache key.
 *
 * Anonymous callers are unaffected — they have no `ctx.user`, their response is the
 * same for all of them, and they are the bulk of this procedure's cache hits.
 * `canCache = false` (set later, when a result `isPrivate`) is NOT a substitute:
 * it makes the middleware skip the block that assigns the TTLs, which leaves the
 * context defaults in place — and for an anonymous caller that default is 60.
 *
 * Sibling procedures do NOT have this procedure's accidental immunity: they never
 * replace `ctx.cache`, so `edgeCacheIt` mutates the root and their TTLs really do
 * reach the header for an authenticated caller. That is only safe because none of
 * them returns a caller-dependent body — a property nothing currently enforces.
 */
const skipEdgeCache = middleware(async ({ input, ctx, next }) => {
  const _input = input as GetAllModelsOutput;

  return next({
    ctx: {
      user: ctx.user,
      cache: {
        ...ctx.cache,
        skip: !!ctx.user || !!_input.favorites || !!_input.hidden,
      },
    },
  });
});

// Add and remove share one quota: each busts the gallery cache of every model the creator owns.
const creatorGalleryHiddenUsersRateLimit = rateLimit(usageLimits('models.gallery-hidden-users'));

// A deleted or taken-down model's epoch urls are withheld from everyone but moderators.
const modelFileUrlsForOwner = ownerOnlyFileUrls<Awaited<ReturnType<typeof getModelHandler>>>({
  ownerId: ({ data }) => data.user.id,
  strip: async (data, { redCapable }) => {
    const view = await trainingDataPublicView(dbRead, data.modelVersions, { redCapable });
    const withheld = isModelDeletedOrTakenDown(data);
    return {
      ...data,
      modelVersions: data.modelVersions.map((version) => {
        const files = withoutFileUrls(view(version.files)) as typeof version.files;
        return {
          ...version,
          files: withheld ? withoutEpochUrls(files) : files,
          // A withheld model's files are refused on every host, so there is nothing to point at.
          offDomainTrainingData: withheld ? null : view.offDomain(version.files),
        };
      }),
    };
  },
  forOwner: (data) => {
    const withheld = isModelDeletedOrTakenDown(data);
    return {
      ...data,
      modelVersions: data.modelVersions.map((version) => {
        const files = trainingDataOwnerView(version.files);
        return { ...version, files: withheld ? withoutEpochUrls(files) : files };
      }),
    };
  },
  lockedFiles: (data, viewer) => ({
    ...data,
    modelVersions: data.modelVersions.map((version) => lockedVersion(version, viewer)),
  }),
});

/**
 * Resolved on the server, never read from the input. The list is asked for at every level, so each
 * addon rule holds if it holds at any level the request may be served, as the image gallery
 * resolves it.
 */
async function resolveAssociatedModelAddons(
  ctx: Pick<
    Context,
    'user' | 'features' | 'req' | 'apiKeyId' | 'apiKeyType' | 'subject' | 'tokenScope'
  >
): Promise<AssociatedModelAddons> {
  const [addons, hidden] = await Promise.all([
    getBrowsingSettingAddons(),
    resolveHiddenPreferenceExclusions(ctx),
  ]);
  const { disableMinor, excludedTagIds } = resolveStrictestAddons(
    addons,
    requestServableLevels(ctx),
    { isModerator: actsAsModerator(ctx) }
  );
  return {
    disableMinor,
    excludedTagIds: [...new Set([...excludedTagIds, ...hidden.excludedTagIds])],
    excludedUserIds: hidden.excludedUserIds,
    excludedModelIds: hidden.excludedModelIds,
  };
}

export const modelRouter = router({
  getById: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getModelByIdSchema)
    .use(modelFileUrlsForOwner)
    .query(getModelHandler),
  getOwner: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .use(modelByIdVisible)
    .query(getModelOwnerHandler),
  /**
   * @ported-to-go feed-go · status: shadow · see ports/manifest.json (id: model.getAll).
   * Changing this behaviour? Update apps/feed-go/internal/server/server.go, apps/feed-go/internal/modelfeed/serve.go in the same PR; CI lists every port a PR touches.
   * Generated by `node scripts/ports/generate.mjs` from ports/manifest.json: edit the manifest, not this block.
   */
  getAll: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getAllModelsInputSchema)
    .use(skipEdgeCache)
    .use(edgeCacheIt({ ttl: 60 }))
    // The Go feed service computes the models feed; Node's implementation is deleted. A caller that
    // still reaches this app (a batched call, a page's in-process SSR call, an API host) is forwarded to
    // the Go service's public route with the no-hand-back header (feed-go-forwarder.ts): its answer, its
    // own error, or SERVICE_UNAVAILABLE, never NOT_FOUND. The input is validated here as before, but
    // forwarded as the caller sent it: the Go service parses it with this schema's rules itself. The
    // call may run under the Go service's Node-timeout parity budget (91 s, FEED_GO_FORWARD_TRPC_ROUTES).
    .use(async ({ next, getRawInput }) => next({ ctx: { forwardInput: await getRawInput() } }))
    .query(
      ({ ctx }) =>
        callFeedGoForwardTrpc({
          procedure: 'model.getAll',
          input: ctx.forwardInput,
          // A page's SSR request carries no parsed query: forward it with none.
          req: { headers: ctx.req.headers, query: ctx.req.query ?? {} },
        }) as Promise<ModelsInfiniteOutput>
    ),
  getLanding: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(modelsLandingShelfSchema)
    .use(edgeCacheSignedOutOnly)
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(getModelsLandingHandler),
  getForYouShelf: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(modelsLandingShelfSchema)
    .query(getForYouShelfHandler),
  getRecentShelf: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(recentModelsShelfSchema)
    .query(getRecentShelfHandler),
  getAllPagedSimple: moderatorProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getAllModelsSchema.extend({ cursor: z.never().optional() }))
    .use(
      cacheIt({
        ttl: 60,
        varyBy: (ctx) => ({ isModerator: ctx.user?.isModerator ?? false }),
      })
    )
    .query(getModelsPagedSimpleHandler),
  getAllInfiniteSimple: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getSimpleModelsInfiniteSchema)
    .query(getSimpleModelsInfiniteHandler),
  getVersions: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getModelVersionsSchema)
    .use(modelByIdVisible)
    .query(getModelVersionsHandler),
  // The model page's two viewer reads in one call (`getUserResourceReview` + `getEngagedModelVersions`);
  // it needs both of their scopes.
  getViewerState: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead | TokenScope.MediaRead })
    .input(getModelViewerStateSchema)
    .query(getModelViewerStateHandler),
  getMyDraftModels: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getAllQuerySchema)
    .query(getMyDraftModelsHandler),
  getMyTrainingModels: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead | TokenScope.AIServicesRead })
    .input(getMyTrainingModelsSchema)
    .query(getMyTrainingModelsHandler),
  getMyAvailableModels: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .query(({ ctx }) => getAvailableModelsByUserId({ userId: ctx.user.id })),
  getAvailableTrainingModels: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead | TokenScope.AIServicesRead })
    .input(limitOnly)
    .query(getAvailableTrainingModelsHandler),
  getRecentlyManuallyAdded: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(limitOnly)
    .query(({ ctx, input }) => getRecentlyManuallyAdded({ userId: ctx.user.id, ...input })),
  getRecentlyRecommended: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(limitOnly)
    .query(({ ctx, input }) => getRecentlyRecommended({ userId: ctx.user.id, ...input })),
  getRecentlyBid: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(limitOnly)
    .query(({ ctx, input }) => getRecentlyBid({ userId: ctx.user.id, ...input })),
  getFeaturedModels: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .query(() => getFeaturedModels()),
  // Which of the cards on screen are on sale. Kept off the feed query and out of the search document:
  // a sale turns on and off at a wall-clock moment, so indexing it would mean re-indexing at every edge.
  getActiveSales: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    // Bounded on its own schema: this is a public procedure reaching raw SQL, and the shared
    // getByIdsSchema has no cap. The cap and the client-side chunk size are one constant, so a
    // surface that grows past it splits into more calls instead of 400ing on every one of them.
    .input(getActiveSalesSchema)
    .query(({ input }) => getActiveSalesForModels(input.ids)),
  getResourceSelect: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getResourceSelectSchema)
    .query(({ ctx, input }) =>
      getResourceSelectModels(input, { user: ctx.user, signal: ctx.signal })
    ),
  upsert: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(modelUpsertSchema)
    .mutation(upsertModelHandler),
  checkSfwFace: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(checkSfwFaceSchema)
    .use(rateLimit(usageLimits('models.sfw-face-checks')))
    .mutation(({ input, ctx }) => checkSfwFace({ ...input, userId: ctx.user.id })),
  getCoverCandidates: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead, requireFullUserCredential: true })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    .query(({ input }) => getCoverCandidates({ modelId: input.id })),
  draftSfwFace: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(draftSfwFaceSchema)
    .use(rateLimit(usageLimits('models.sfw-face-drafts')))
    .mutation(({ input, ctx }) => draftSfwFace({ ...input, userId: ctx.user.id })),
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsDelete })
    .input(deleteModelSchema)
    .use(isOwnerOrModerator)
    .mutation(deleteModelHandler),
  publish: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(publishModelSchema)
    .use(isOwnerOrModerator)
    .mutation(publishModelHandler),
  unpublish: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(unpublishModelSchema)
    .use(isOwnerOrModerator)
    .mutation(unpublishModelHandler),
  getEarlyAccessRefundRequirement: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    // Annotated so dropping a field is a type error rather than a silently missing dialog: the
    // caller reads `exemptBuyerCount > 0`, which an absent field answers with `false`.
    .query(
      async ({ input }): Promise<EarlyAccessRefundSummary> =>
        toEarlyAccessRefundSummary(await getModelEarlyAccessRefundRequirement(input))
    ),
  // TODO - TEMP HACK for reporting modal
  getModelReportDetails: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .query(getModelReportDetailsHandler),
  getModelDetailsForReview: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .use(modelByIdVisible)
    .query(getModelDetailsForReviewHandler),
  restore: moderatorProcedure.input(getByIdSchema).mutation(restoreModelHandler),
  getDownloadCommand: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getDownloadSchema)
    .query(getDownloadCommandHandler),
  reorderVersions: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(reorderModelVersionsSchema)
    .use(isOwnerOrModerator)
    .mutation(reorderModelVersionsHandler),
  toggleLock: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(toggleModelLockSchema)
    .use(isOwnerOrModerator)
    .mutation(toggleModelLockHandler),
  toggleLockComments: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(toggleModelLockSchema)
    .use(isOwnerOrModerator)
    .mutation(({ input }) => toggleLockComments(input)),
  getSimple: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .use(modelByIdVisible)
    .query(({ input, ctx }) => getSimpleModelWithVersions({ id: input.id, ctx })),
  requestReview: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(getByIdSchema)
    .use(isOwnerOrModerator)
    .mutation(requestReviewHandler),
  declineReview: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(declineReviewSchema)
    .use(isOwnerOrModerator)
    .mutation(declineReviewHandler),
  changeMode: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(changeModelModifierSchema)
    .use(isOwnerOrModerator)
    .mutation(changeModelModifierHandler),
  getWithCategoriesSimple: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getModelsWithCategoriesSchema)
    .query(({ input, ctx }) =>
      getAllModelsWithCategories({
        ...input,
        viewer: ctx.user,
        poiViewer: ownerOrModeratorViewer(ctx),
      })
    ),
  setCategory: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(setModelsCategorySchema)
    .mutation(({ input, ctx }) => setModelsCategory({ ...input, userId: ctx.user?.id })),
  findResourcesToAssociate: moderatorProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(findResourcesToAssociateSchema)
    .query(findResourcesToAssociateHandler),
  /**
   * @ported-to-go feed-go · status: shadow · see ports/manifest.json (id: model.getAssociatedResourcesCardData).
   * Changing this behaviour? Update apps/feed-go/internal/server/associated.go, apps/feed-go/internal/modelfeed/assoc.go in the same PR; CI lists every port a PR touches.
   * Generated by `node scripts/ports/generate.mjs` from ports/manifest.json: edit the manifest, not this block.
   */
  getAssociatedResourcesCardData: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getAssociatedResourcesSchema)
    .use(associationSourceVisible)
    .query(getAssociatedResourcesCardDataHandler),
  getAssociatedResourcesSimple: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getAssociatedResourcesSchema)
    .use(associationSourceVisible)
    .query(async ({ input, ctx }) => {
      const { items, regionDependent } = await getAssociatedResourcesSimple(
        {
          ...input,
          ...(await resolveAssociatedModelAddons(ctx)),
          site: modelFaceReader(ctx).site,
        },
        ...associatedResourcesReadersOf(ctx)
      );
      if (regionDependent) keepAnswerOutOfEdgeCache(ctx);
      return items;
    }),
  setAssociatedResources: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(setAssociatedResourcesSchema)
    .mutation(async ({ input, ctx }) =>
      setAssociatedResources(
        { ...input, ...(await resolveAssociatedModelAddons(ctx)) },
        ctx.user,
        ...associatedResourcesReadersOf(ctx)
      )
    ),
  rescan: moderatorProcedure.input(getByIdSchema).mutation(({ input }) => rescanModel(input)),
  getModelsByHash: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(modelByHashesInput)
    .mutation(getModelByHashesHandler),
  getTemplateFields: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getModelTemplateFieldsSchema)
    .query(getModelTemplateFieldsHandler),
  getModelTemplateFieldsFromBounty: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .query(getModelTemplateFromBountyHandler),
  getGallerySettings: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .query(getModelGallerySettingsHandler),
  updateGallerySettings: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(updateGallerySettingsSchema)
    .use(isOwnerOrModerator)
    .mutation(updateGallerySettingsHandler),
  toggleGalleryPostHidden: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(toggleGalleryPostHiddenSchema)
    .use(isOwnerOrModerator)
    .mutation(toggleGalleryPostHiddenHandler),
  // Always the caller's own list: a moderator editing someone else's model never reaches it.
  getCreatorGalleryHiddenUsers: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .query(({ ctx }) => getCreatorGalleryHiddenUsers(ctx.user.id)),
  addCreatorGalleryHiddenUser: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(upsertCreatorGalleryHiddenUserSchema)
    .use(creatorGalleryHiddenUsersRateLimit)
    .mutation(({ ctx, input }) =>
      addCreatorGalleryHiddenUser({
        creatorId: ctx.user.id,
        userId: input.userId,
        note: input.note,
      })
    ),
  updateCreatorGalleryHiddenUserNote: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(upsertCreatorGalleryHiddenUserSchema)
    .mutation(({ ctx, input }) =>
      updateCreatorGalleryHiddenUserNote({
        creatorId: ctx.user.id,
        userId: input.userId,
        note: input.note,
      })
    ),
  removeCreatorGalleryHiddenUser: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(removeCreatorGalleryHiddenUserSchema)
    .use(creatorGalleryHiddenUsersRateLimit)
    .mutation(({ ctx, input }) =>
      removeCreatorGalleryHiddenUser({ creatorId: ctx.user.id, userId: input.userId })
    ),
  toggleCheckpointCoverage: moderatorProcedure
    .input(toggleCheckpointCoverageSchema)
    .mutation(toggleCheckpointCoverageHandler),
  copyGallerySettings: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(copyGallerySettingsSchema)
    .use(isOwnerOrModerator)
    .mutation(copyGalleryBrowsingLevelHandler),
  getCollectionShowcase: publicProcedure
    .meta({ requiredScope: TokenScope.ModelsRead })
    .input(getByIdSchema)
    .query(getModelCollectionShowcaseHandler),
  setCollectionShowcase: protectedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(setModelCollectionShowcaseSchema)
    .use(isOwnerOrModerator)
    .mutation(setModelCollectionShowcaseHandler),
  migrateToCollection: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(migrateResourceToCollectionSchema)
    .use(isOwnerOrModerator)
    .mutation(({ input, ctx }) =>
      migrateResourceToCollection({ ...input, isModerator: ctx.user.isModerator })
    ),
  privateModelFromTraining: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(privateModelFromTrainingSchema)
    .mutation(privateModelFromTrainingHandler),
  publishPrivateModel: guardedProcedure
    .meta({ requiredScope: TokenScope.ModelsWrite })
    .input(publishPrivateModelSchema)
    .use(isOwnerOrModerator)
    .mutation(publishPrivateModelHandler),
  toggleCannotPromote: moderatorProcedure
    .input(getByIdSchema)
    .mutation(({ input, ctx }) =>
      toggleCannotPromote({ ...input, isModerator: ctx.user.isModerator ?? false })
    ),
  setOfficial: moderatorProcedure
    .input(setModelOfficialSchema)
    .mutation(({ input, ctx }) =>
      setModelOfficial({ ...input, isModerator: ctx.user.isModerator ?? false })
    ),
  setMinor: moderatorProcedure.input(setModelMinorSchema).mutation(setModelMinorHandler),
  setPoi: moderatorProcedure.input(setModelPoiSchema).mutation(setModelPoiHandler),
  setSfwOnly: moderatorProcedure.input(setModelSfwOnlySchema).mutation(setModelSfwOnlyHandler),
});
