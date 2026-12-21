import { Prisma } from '@prisma/client';
import {
  bannedUserUnpublishMeta,
  unpublishedByOtherSql,
} from '~/server/common/model-moderator-action';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { newTagNames } from '~/server/services/new-tag-names';
import { TRPCError } from '@trpc/server';
import { dbRead, dbWrite } from '~/server/db/client';
import { loadKyselyDb } from '~/server/db/kyselyDb.lazy';
import { readPostModel3dViaKysely } from '~/server/services/hot-reads-5.reads';
import { userContentOverviewCache } from '~/server/redis/caches';
import { resolveDownloadUrl } from '~/utils/delivery-worker';
import { resolveActorFor } from '~/utils/resolve-attribution';
import { getCreatorGalleryHiddenUserIds } from '~/server/services/creator-gallery-hidden-users.service';
import {
  getGetUrl,
  getS3Client,
  getUploadBucket,
  getUploadS3Client,
  isB2Url,
} from '~/utils/s3-utils';
import type { TagTarget } from '~/shared/utils/prisma/enums';
import {
  EntityType,
  JobQueueType,
  MetricTimeframe,
  Model3DStatus,
} from '~/shared/utils/prisma/enums';
import { enqueueJobs } from '~/server/services/job-queue.service';
import {
  onlySelectableLevels,
  parseBitwiseBrowsingLevel,
  publicBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { canViewPoiModel } from '~/server/utils/poi-model-visibility';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import {
  getAvailableCollectionItemsFilterForUser,
  getUserCollectionPermissionsById,
} from '~/server/services/collection.service';
import { enforceBlockedBrowsingTags } from '~/server/services/blocked-browsing-tags.service';
import { getBlockedBrowsingTags } from '~/server/services/system-cache';
import {
  model3dListedToOthersWhere,
  model3dReachableByIdWhere,
} from '~/server/services/semantic-model3d-eligibility';
import { imageSelect } from '~/server/selectors/image.selector';
import { userWithCosmeticsSelect } from '~/server/selectors/user.selector';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwDbError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import type {
  DeleteModel3DInput,
  EnsureModel3DFromWorkflowInput,
  GetModel3DByIdInput,
  GetModel3DByPostIdInput,
  GetModel3DByWorkflowIdInput,
  GetModel3DFilesInput,
  GetModel3DRelatedPostsInput,
  GetModel3DReviewSummaryInput,
  GetModel3DsInfiniteInput,
  GetModel3DTagsInput,
  Model3DGallerySettingsSchema,
  PublishModel3DInput,
  RestoreModel3DInput,
  SetModel3DNsfwLevelInput,
  ToggleModel3DFlagInput,
  UnpublishModel3DInput,
  ToggleModel3DGalleryPostHiddenInput,
  UpdateModel3DGallerySettingsInput,
  UpsertModel3DInput,
} from '~/server/schema/model3d.schema';
import { Model3DSort } from '~/server/schema/model3d.schema';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import { getWorkflow } from '~/server/services/orchestrator/workflows';
import { maxNsfwLevel } from '~/shared/constants/orchestrator.constants';
import {
  getModel3DPostBlock,
  model3DPostImages,
} from '~/server/services/model3d-rating-v2.service';
import { NsfwLevel } from '~/server/common/enums';
import {
  imageNotRestrictedWhere,
  isClearOfReviewHold,
  notHeldForReviewWhere,
  ownerMediaAllowedWhere,
  servableView,
  withServableImage,
} from '~/server/common/image-visibility';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { handlePolyGenWorkflowResult } from '~/server/services/orchestrator/handlers/polyGen.handler';
import { getPolyGenPrimaryModel } from '~/server/orchestrator/polygen/polygen-output';
import type { ImageBlob, PolyGenStep, Workflow, WorkflowStep } from '@civitai/orchestration-client';
import type { Context } from '~/server/createContext';
import type { SessionUser as AppSessionUser } from '~/types/session';
import { actsAsModerator } from '~/server/utils/image-media-visibility';

type SessionUser = {
  id: number;
  isModerator?: boolean | null;
  username?: string | null;
};

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

const model3dFileSelect = {
  id: true,
  name: true,
  url: true,
  sizeKB: true,
  format: true,
  // Surfaced so the detail page / download dropdown can label a file's
  // semantic role (primary / rigged / animated / walking / running /
  // walking-armature / running-armature) — the format alone isn't
  // enough to distinguish, e.g., the base GLB from the rigged GLB.
  variant: true,
  isPrimary: true,
  metadata: true,
  virusScanResult: true,
  virusScanMessage: true,
  scannedAt: true,
  exists: true,
  createdAt: true,
} satisfies Prisma.Model3DFileSelect;

// Every image a 3D model read returns: never its generation data, which no 3D model surface shows
// and which an image's owner may have hidden.
const model3dImageSelect = { ...imageSelect, meta: false } satisfies Prisma.ImageSelect;

const forDisplay = <T extends Parameters<typeof imageForViewer>[0]>(image: T | null) =>
  image && imageForViewer(image, false);

type WrittenImage = Parameters<typeof imageForViewer>[0] & {
  userId: number;
  needsReview: string | null;
};

/**
 * The `ServableOptions` of a 3D model read: an image under any review is shown only to its uploader
 * (with `asOwner`) and to moderators, and one under `CSAM_REVIEW_FLAG` to neither.
 */
const model3dView = (view: { asOwner: boolean; asModerator: boolean }) => ({
  ...servableView(view),
  everyReviewHolds: true,
});

/**
 * A write's `model3dDetailSelect` row as its caller gets it back: each image past its review hold
 * (`model3dView`), then stripped.
 */
const detailForDisplay = <
  T extends { thumbnailImage: WrittenImage | null; sourceImage: WrittenImage | null }
>(
  row: T,
  user: Pick<SessionUser, 'id' | 'isModerator'>,
  asOwner: boolean
): T => {
  const view = model3dView({ asOwner, asModerator: !!user.isModerator });
  const shown = <I extends WrittenImage>(image: I | null) =>
    image && isClearOfReviewHold(image, user.id, view) ? forDisplay(image) : null;
  return { ...row, thumbnailImage: shown(row.thumbnailImage), sourceImage: shown(row.sourceImage) };
};

const model3dDetailSelect = {
  id: true,
  name: true,
  description: true,
  userId: true,
  thumbnailImageId: true,
  thumbnailImage: { select: model3dImageSelect },
  licenseId: true,
  license: true,
  licenseDetails: true,
  workflowId: true,
  sourceImageId: true,
  sourceImage: { select: model3dImageSelect },
  generationParams: true,
  status: true,
  nsfw: true,
  tosViolation: true,
  poi: true,
  minor: true,
  unlisted: true,
  lockedProperties: true,
  availability: true,
  nsfwLevel: true,
  meta: true,
  createdAt: true,
  updatedAt: true,
  publishedAt: true,
  deletedAt: true,
  deletedBy: true,
  user: { select: userWithCosmeticsSelect },
  files: {
    select: model3dFileSelect,
    orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }] as Prisma.Model3DFileOrderByWithRelationInput[],
  },
  tags: {
    select: { tag: { select: { id: true, name: true } } },
  },
  metric: true,
} satisfies Prisma.Model3DSelect;

const model3dListSelect = {
  id: true,
  name: true,
  userId: true,
  status: true,
  nsfw: true,
  nsfwLevel: true,
  unlisted: true,
  // Flags + lockedProperties surfaced for the feed-card actions dropdown
  // (Model3DActionsMenu reuses the same shape on the detail page and the card).
  tosViolation: true,
  poi: true,
  minor: true,
  lockedProperties: true,
  availability: true,
  publishedAt: true,
  createdAt: true,
  thumbnailImageId: true,
  thumbnailImage: { select: model3dImageSelect },
  user: { select: userWithCosmeticsSelect },
  metric: true,
  // Tags drive client-side `useApplyHiddenPreferences` filtering on the feed.
  // The hook's `'model3d'` branch reads a flat number[] of tagIds, mirroring
  // the `'models'` branch (`models.tags = tagsOnModels.map(x => x.tagId)`).
  tags: { select: { tagId: true } },
} satisfies Prisma.Model3DSelect;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a `MetricTimeframe` to the JS Date marking the start of that window.
 * Returns `null` for AllTime (caller should skip the filter entirely).
 */
const periodStartDate = (period: MetricTimeframe): Date | null => {
  if (period === MetricTimeframe.AllTime) return null;
  const now = new Date();
  const d = new Date(now);
  switch (period) {
    case MetricTimeframe.Day:
      d.setDate(d.getDate() - 1);
      return d;
    case MetricTimeframe.Week:
      d.setDate(d.getDate() - 7);
      return d;
    case MetricTimeframe.Month:
      d.setMonth(d.getMonth() - 1);
      return d;
    case MetricTimeframe.Year:
      d.setFullYear(d.getFullYear() - 1);
      return d;
    default:
      return null;
  }
};

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

/** The 3D models a non-moderator viewer may reach by id, before the POI check on the row. */
const model3dServableWhere = (userId?: number): Prisma.Model3DWhereInput => ({
  OR: [
    ...(userId ? [{ userId }] : []),
    {
      status: Model3DStatus.Published,
      deletedAt: null,
      nsfwLevel: { not: NsfwLevel.Blocked },
      ...model3dReachableByIdWhere,
    },
  ],
});

/** Whether reads keyed by a 3D model's id answer this viewer. */
export const canServeModel3DById = async (
  id: number,
  { userId, isModerator }: { userId?: number; isModerator?: boolean }
) => {
  if (isModerator) return true;
  const row = await dbRead.model3D.findFirst({
    where: { id, ...model3dServableWhere(userId) },
    select: { userId: true, poi: true },
  });
  return !!row && canViewPoiModel(row.poi, row.userId, { id: userId });
};

/** For writes keyed by a 3D model's id: a deleted or unservable model answers as a missing one. */
export const getWritableModel3DById = async (
  id: number,
  { userId, isModerator }: { userId?: number; isModerator?: boolean | null }
) => {
  const model3d = await dbRead.model3D.findUnique({
    where: { id },
    select: { id: true, userId: true, deletedAt: true },
  });
  if (
    !model3d ||
    model3d.deletedAt ||
    !(await canServeModel3DById(id, { userId, isModerator: !!isModerator }))
  )
    throw throwNotFoundError(`No 3D model with id ${id}`);
  return model3d;
};

/** `getWritableModel3DById` for a review: a review of a model it refuses answers as a missing one. */
export const getWritableModel3DReviewById = async (
  id: number,
  { userId, isModerator }: { userId?: number; isModerator?: boolean | null }
) => {
  const review = await dbRead.model3DReview.findUnique({
    where: { id },
    select: { id: true, model3dId: true, model3d: { select: { deletedAt: true } } },
  });
  if (
    !review ||
    review.model3d.deletedAt ||
    !(await canServeModel3DById(review.model3dId, { userId, isModerator: !!isModerator }))
  )
    throw throwNotFoundError(`No review with id ${id}`);
  return review;
};

/** Counts a download only of a 3D model the viewer may reach. */
export const trackModel3DDownload = async ({
  id,
  userId,
  isModerator,
  track,
}: {
  id: number;
  userId?: number;
  isModerator?: boolean;
  track: Pick<Context['track'], 'file'>;
}) => {
  await getWritableModel3DById(id, { userId, isModerator });
  return track.file({ type: 'Download', entityType: 'Model3D', entityId: id });
};

export type Model3DGetById = NonNullable<Awaited<ReturnType<typeof getModel3DById>>>;
export const getModel3DById = async ({
  id,
  user,
  asOwner = false,
  asModerator = false,
}: GetModel3DByIdInput & {
  user?: SessionUser | null;
  /** `isSessionOrFullUserKey(ctx)`: the viewer's own held image is served. */
  asOwner?: boolean;
  /** `actsAsModerator(ctx)`: a moderator keeps every hold but `CSAM_REVIEW_FLAG`. */
  asModerator?: boolean;
}) => {
  try {
    const isModerator = asModerator;
    const model3d = await dbRead.model3D.findUnique({
      where: { id },
      select: model3dDetailSelect,
    });
    if (!model3d) throw throwNotFoundError(`No 3D model with id ${id}`);

    if (!(await canServeModel3DById(id, { userId: user?.id, isModerator })))
      throw throwNotFoundError(`No 3D model with id ${id}`);

    // The signed-in user's own recommend (thumbs-up), so the detail page can
    // render the gold thumbs-up toggle in its correct state.
    const userReview = user
      ? await dbRead.model3DReview.findUnique({
          where: { model3dId_userId: { model3dId: id, userId: user.id } },
          select: { id: true, recommended: true },
        })
      : null;

    const servable = withServableImage(
      withServableImage(model3d, 'thumbnailImage', user?.id, model3dView({ asOwner, asModerator })),
      'sourceImage',
      user?.id,
      model3dView({ asOwner, asModerator })
    );
    return {
      ...servable,
      thumbnailImage: forDisplay(servable.thumbnailImage),
      sourceImage: forDisplay(servable.sourceImage),
      tags: model3d.tags.map((t) => t.tag),
      userReview,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

/**
 * Look up a Model3D by its orchestrator workflowId. Used by the queue-card
 * "Post from Generation" flow — the polyGen workflow result handler creates the
 * draft Model3D keyed on workflowId, and the queue card needs to resolve that
 * id before creating the Post.
 *
 * Returns null (not throws) when the row hasn't been created yet, so the UI
 * can poll / display a friendly "still processing" state.
 */
export const getModel3DByWorkflowId = async ({
  input,
  user,
  asModerator = false,
}: {
  input: GetModel3DByWorkflowIdInput;
  user?: SessionUser | null;
  /** `actsAsModerator(ctx)`: another user's draft is readable. */
  asModerator?: boolean;
}) => {
  try {
    const row = await dbRead.model3D.findUnique({
      where: { workflowId: input.workflowId },
      select: { id: true, userId: true, status: true, deletedAt: true, workflowId: true },
    });
    if (!row) return null;
    // The draft is owner- or mod-readable only — public can't peek at someone
    // else's draft via the orchestrator's workflow id.
    const isOwner = !!user && row.userId === user.id;
    if (!asModerator && !isOwner) return null;
    if (row.deletedAt) return null;
    return row;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

/** False for an image `assertNotDealFileImages` refuses as a use: a source image is dropped, not refused. */
async function usableHere(imageId: number) {
  try {
    await assertNotDealFileImages([imageId], 'used here');
    return true;
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') return false;
    throw error;
  }
}

/**
 * Lazily materialize the Model3D draft for a completed PolyGen workflow.
 *
 * `handlePolyGenWorkflowResult` (the result handler that copies blobs to S3
 * and inserts the Model3D row) currently has no upstream caller — the
 * webhook wiring isn't in place yet. This mutation closes that gap on
 * demand: when the "Post from Generation" CTA fires, we look up the
 * existing draft and, if missing, fetch the workflow from the orchestrator,
 * extract the polyGen step output, and run the handler synchronously.
 *
 * Idempotent: re-running on the same workflowId returns the existing draft
 * (the handler itself is idempotent on `Model3D.workflowId UNIQUE`).
 */
export const ensureModel3DFromWorkflow = async ({
  input,
  user,
  ctx,
}: {
  input: EnsureModel3DFromWorkflowInput;
  // The full session user: the v2 rating's limits and flag read the user's tier and Flipt context.
  user: AppSessionUser;
  ctx: Context;
}) => {
  // Fast path: draft already exists (handler ran earlier, or a prior
  // ensureFromWorkflow call landed it).
  const existing = await getModel3DByWorkflowId({ input, user, asModerator: actsAsModerator(ctx) });
  if (existing) return existing;

  try {
    const token = await getOrchestratorToken(user.id, ctx);
    const workflow: Workflow = await getWorkflow({
      token,
      path: { workflowId: input.workflowId },
    });

    // Confirm ownership; the orchestrator-side workflow has no userId so we
    // trust the SessionUser + the result handler's uniqueness on workflowId.
    if (!workflow.steps?.length) {
      throw throwBadRequestError('Workflow has no steps to materialize');
    }
    const polyGenStep = workflow.steps.find((s: WorkflowStep) => s.$type === 'polyGen') as
      | PolyGenStep
      | undefined;
    const primaryModel = polyGenStep?.output
      ? getPolyGenPrimaryModel(polyGenStep.output)
      : undefined;
    if (!polyGenStep?.output || !primaryModel) {
      throw throwBadRequestError('Workflow has no PolyGen output to materialize a 3D model from');
    }

    // The chained `model3DPreview` step (see polygen-graph.handler) renders the
    // centered 2D preview the user actually saw in the queue card. Prefer it as
    // the saved thumbnail over the polyGen auto-thumbnail. It's not in the
    // client's WorkflowStep union, so reach into its image output structurally.
    const previewStep = workflow.steps.find((s: WorkflowStep) => s.$type === 'model3DPreview') as
      | { output?: { images?: ImageBlob[] } }
      | undefined;
    const {
      coverOverride: thumbnailOverride,
      cover,
      ratedUrls,
    } = model3DPostImages(previewStep?.output?.images ?? [], polyGenStep.output.thumbnail);

    // The mesh blob is never rated by the orchestrator, so the effective rating
    // comes from the preview renders / auto-thumbnail.
    const effectiveNsfwLevel = maxNsfwLevel([
      primaryModel.nsfwLevel,
      polyGenStep.output.thumbnail?.nsfwLevel,
      ...(previewStep?.output?.images ?? []).map((img) => img?.nsfwLevel),
    ]);
    const postBlock = await getModel3DPostBlock({
      primaryModel,
      effectiveNsfwLevel,
      allowMatureContent: workflow.allowMatureContent,
      user,
      req: ctx.req,
      // A result with no preview render (FBX-only Tripo quad) is rated on the auto-thumbnail it shows.
      previewUrls: ratedUrls,
      coverUrl: cover?.url ?? undefined,
      workflowId: input.workflowId,
    });
    if (postBlock) throw throwBadRequestError(postBlock);

    const meta = (workflow.metadata ?? {}) as Record<string, unknown>;
    const generationParams = (meta.params ?? {}) as Record<string, unknown>;
    // Workflow metadata is user-patchable: keep the source image only if it is the caller's own.
    const claimedSourceImageId =
      Number.isInteger(meta.sourceImageId) && (meta.sourceImageId as number) > 0
        ? (meta.sourceImageId as number)
        : undefined;
    const sourceImage = claimedSourceImageId
      ? await dbRead.image.findUnique({
          where: { id: claimedSourceImageId },
          select: { userId: true },
        })
      : null;
    const sourceImageId =
      sourceImage?.userId === user.id && (await usableHere(claimedSourceImageId!))
        ? claimedSourceImageId
        : undefined;

    await handlePolyGenWorkflowResult({
      workflowId: input.workflowId,
      userId: user.id,
      output: polyGenStep.output,
      // generationParams is typed against the form-input shape upstream; the
      // workflow metadata carries the same snapshot, so a structural pass is
      // safe.
      generationParams: generationParams as never,
      sourceImageId,
      thumbnailOverride,
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }

  const created = await getModel3DByWorkflowId({ input, user, asModerator: actsAsModerator(ctx) });
  if (!created) {
    // Handler succeeded but the row didn't land — surface a server error
    // rather than silently leaving the CTA stuck.
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to materialize Model3D draft from workflow',
    });
  }
  return created;
};

/**
 * Feed rows in the card's shape: tags flattened for `useApplyHiddenPreferences`, and the viewer's
 * own recommend (thumbs-up) per row so the card renders it toggled.
 */
async function withUserReviews(
  rows: Prisma.Model3DGetPayload<{ select: typeof model3dListSelect }>[],
  user?: SessionUser | null,
  asOwner = false,
  asModerator = false
) {
  const rowIds = rows.map((r) => r.id);
  const userReviews =
    user && rowIds.length
      ? await dbRead.model3DReview.findMany({
          where: { userId: user.id, model3dId: { in: rowIds } },
          select: { id: true, model3dId: true, recommended: true },
        })
      : [];
  const reviewByModel = new Map(userReviews.map((r) => [r.model3dId, r]));
  return rows.map(({ tags, ...rest }) => {
    const review = reviewByModel.get(rest.id);
    const servable = withServableImage(
      rest,
      'thumbnailImage',
      user?.id,
      model3dView({ asOwner, asModerator })
    );
    return {
      ...servable,
      thumbnailImage: forDisplay(servable.thumbnailImage),
      tags: tags.map((t) => t.tagId),
      userReview: review ? { id: review.id, recommended: review.recommended } : null,
    };
  });
}

/**
 * The feed cards of the given 3D models, unordered, with no visibility rule of its own: the caller
 * decides which ids may be shown.
 */
export async function getModel3DFeedItemsByIds({
  ids,
  user,
  asOwner = false,
  asModerator = false,
}: {
  ids: number[];
  user?: SessionUser | null;
  /** `isSessionOrFullUserKey(ctx)`: the viewer's own held thumbnail is served. */
  asOwner?: boolean;
  /** `actsAsModerator(ctx)`: a moderator keeps every hold but `CSAM_REVIEW_FLAG`. */
  asModerator?: boolean;
}) {
  if (!ids.length) return [];
  const rows = await dbRead.model3D.findMany({
    where: { id: { in: ids } },
    select: model3dListSelect,
  });
  return withUserReviews(rows, user, asOwner, asModerator);
}

export type Model3DGetInfinite = AsyncReturnType<typeof getModel3DsInfinite>;
export const getModel3DsInfinite = async ({
  limit,
  cursor,
  query,
  userId,
  username,
  status,
  statuses,
  tagIds,
  collectionId,
  includeDrafts,
  sort,
  period,
  animated,
  unrated,
  browsingLevel,
  user,
  asOwner = false,
  asModerator = false,
}: GetModel3DsInfiniteInput & {
  user?: SessionUser | null;
  /** `isSessionOrFullUserKey(ctx)`: the viewer's own held thumbnail is served. */
  asOwner?: boolean;
  /** `actsAsModerator(ctx)`: a moderator keeps every hold but `CSAM_REVIEW_FLAG`. */
  asModerator?: boolean;
}) => {
  try {
    const isModerator = asModerator;

    // Access to the feed is gated by the `model3dFeed` flag at the router /
    // page layer. Content visibility below is self-contained — the status
    // filter serves Published-only to non-owners, drafts are gated to
    // owner/mod, and unrated/nsfw rows are filtered for non-owners — so the
    // feed is safe to serve to anonymous + non-mod viewers (previously they
    // were short-circuited to an empty list, which hid the public feed).

    const AND: Prisma.Model3DWhereInput[] = [{ deletedAt: null }];

    // Status filter — drafts/published are MUTUALLY EXCLUSIVE tabs on the
    // profile page. The legacy `!allowDrafts` shape only suppressed the
    // Published filter without pushing a Draft filter, so the drafts tab
    // returned every status (including published). The ownership check
    // also required `userId === user.id`, but the profile page sends
    // `username` (not `userId`), so self-view never qualified for drafts.
    const isOwner =
      !!user &&
      ((!!userId && userId === user.id) ||
        (!!username && !!user.username && username.toLowerCase() === user.username.toLowerCase()));
    const canSeeDrafts = isModerator || isOwner;
    const requestedStatuses = statuses?.length ? statuses : status ? [status] : undefined;

    if (requestedStatuses) {
      AND.push({
        status: canSeeDrafts ? { in: requestedStatuses } : Model3DStatus.Published,
      });
    } else {
      const wantDrafts = includeDrafts ?? false;

      if (wantDrafts && canSeeDrafts) {
        AND.push({ status: { in: [Model3DStatus.Draft, Model3DStatus.Unpublished] } });
      } else {
        // Default: Published only for EVERYONE — even mods. The main /3d-models
        // feed should never leak drafts; mods inspect drafts via their own
        // tools by passing explicit `statuses` (e.g. the profile page does
        // exactly this for mod-viewing-someone-else's drafts).
        AND.push({ status: Model3DStatus.Published });
      }
    }

    if (userId) AND.push({ userId });
    if (username) AND.push({ user: { username } });

    if (!canSeeDrafts) AND.push(model3dListedToOthersWhere);
    const feed: Parameters<typeof enforceBlockedBrowsingTags>[0] = {
      browsingLevel,
      userId,
      username,
      tags: tagIds,
    };
    const { emptyResult } = await enforceBlockedBrowsingTags(feed, {
      id: user?.id,
      username: user?.username,
      isModerator,
    });
    if (emptyResult) return { items: [], nextCursor: undefined };
    const { disablePoi, disableMinor, excludedTagIds = [], tags: allowedTagIds } = feed;
    if (excludedTagIds.length) AND.push({ tags: { none: { tagId: { in: excludedTagIds } } } });
    if (disablePoi) AND.push(user ? { OR: [{ poi: false }, { userId: user.id }] } : { poi: false });
    if (disableMinor)
      AND.push(user ? { OR: [{ minor: false }, { userId: user.id }] } : { minor: false });
    if (query) AND.push({ name: { contains: query, mode: 'insensitive' } });
    if (allowedTagIds?.length) AND.push({ tags: { some: { tagId: { in: allowedTagIds } } } });

    if (collectionId) {
      const permissions = await getUserCollectionPermissionsById({
        id: collectionId,
        userId: user?.id,
        isModerator,
      });
      if (!permissions.read) return { items: [], nextCursor: undefined };

      const { AND: collectionItemAND } = getAvailableCollectionItemsFilterForUser({
        permissions,
        userId: user?.id,
      });
      AND.push({ collectionItems: { some: { collectionId, AND: collectionItemAND } } });
    }

    // PolyGen `enableAnimation` toggle. JSON path equality against the
    // form-input snapshot stored on `Model3D.generationParams`. The
    // standalone `rigged` filter is gone (rigging now follows animation
    // at submit time via `toMeshyPolyGenInput`), so we only key off
    // `enableAnimation`. Older records with `enableRigging: true,
    // enableAnimation: false` still exist but aren't filterable — they
    // surface only via the unfiltered feed / direct link.
    if (animated) {
      AND.push({ generationParams: { path: ['enableAnimation'], equals: true } });
    }

    // Browsing-level shield. `Model3D.nsfwLevel` is derived from the single
    // thumbnail Image (`updateModel3DNsfwLevels`), so the stored value is
    // always a single-bit NsfwLevel power-of-2 — we can use a plain `in`
    // against the bits unpacked from the requested browsing flag instead of
    // dropping to raw SQL for a bitwise AND (the Model feed has to bit_or
    // across versions, so it uses Meilisearch + raw SQL; we don't need that
    // here).
    //
    // Mirrors the Image feed shape (image.service.ts ~L1732):
    //   `(nsfwLevel & browsingLevel) != 0 AND nsfwLevel != 0`
    //
    // Two clauses, applied independently:
    //   1. Unrated gate: `nsfwLevel != 0` for everyone EXCEPT mods + owners
    //      of the scoped query (their own profile tab). This applies even
    //      when the browsing-level bitmask is 0 / unresolved — without this
    //      clause, a client briefly sending `browsingLevel=0` (e.g. before
    //      `useBrowsingLevelDebounced` resolves on first paint) would leak
    //      unrated items into the public feed.
    //   2. Browsing-level bitmask: the standard rating intersection.
    const isOwnerScoped =
      !!user &&
      ((!!userId && userId === user.id) ||
        (!!username && !!user.username && username.toLowerCase() === user.username.toLowerCase()));
    const canSeeUnrated = isModerator || isOwnerScoped;

    if (unrated && canSeeUnrated) {
      // Mod/owner "unrated" filter — surface only not-yet-rated rows so mods
      // can find + rate them. Bypasses the browsing-level filter entirely.
      AND.push({ nsfwLevel: 0 });
    } else {
      if (!canSeeUnrated) {
        AND.push({ nsfwLevel: { not: 0 } });
      }

      // `browsingLevel` is already clamped per-request by the `applyDomainFeature`
      // middleware on `publicProcedure` — SFW on the green domain, for everyone
      // including mods. Trust it (like the models feed does) and default to
      // SFW-public when it's absent/0, so a missing level can never fall back to
      // "all levels" and leak mature content into the feed.
      const effectiveBrowsingLevel = browsingLevel || publicBrowsingLevelsFlag;
      const allowedLevels = parseBitwiseBrowsingLevel(effectiveBrowsingLevel);
      if (allowedLevels.length > 0) {
        if (canSeeUnrated) {
          // Owners + mods may still see their unrated drafts (nsfwLevel = 0).
          AND.push({
            OR: [{ nsfwLevel: { in: allowedLevels } }, { nsfwLevel: 0 }],
          });
        } else {
          AND.push({ nsfwLevel: { in: allowedLevels } });
        }
      }
    }

    // Period filter — clamps the feed to rows published (or, for unpublished
    // owner views, created) inside the requested window. Mirrors the regular
    // models feed's "date posted" dropdown.
    if (period && period !== MetricTimeframe.AllTime) {
      const since = periodStartDate(period);
      if (since) {
        AND.push({
          OR: [{ publishedAt: { gte: since } }, { createdAt: { gte: since } }],
        });
      }
    }

    // Sort. Default (or `Newest`) keeps the existing publishedAt-desc behavior.
    // The metric-driven sorts orderBy the related Model3DMetric row; counts
    // are non-nullable Ints (Prisma default 0 backfill), so plain `'desc'`
    // — `{ sort, nulls }` is only valid on nullable scalars.
    const orderBy: Prisma.Model3DOrderByWithRelationInput[] = (() => {
      switch (sort) {
        case Model3DSort.MostDownloaded:
          return [{ metric: { downloadCount: 'desc' } }, { id: 'desc' }];
        case Model3DSort.MostLiked:
          // "Most Liked" = thumbs-up (recommend) count. `reactionCount` used to
          // back this but it was copied from the thumbnail image's reactions —
          // a metric nothing feeds — so it was effectively always 0.
          return [{ metric: { recommendedCount: 'desc' } }, { id: 'desc' }];
        case Model3DSort.Newest:
        default:
          return [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }];
      }
    })();

    const take = Math.min(limit, 100);
    const rows = await dbRead.model3D.findMany({
      take: take + 1,
      where: { AND },
      cursor: cursor ? { id: cursor } : undefined,
      orderBy,
      select: model3dListSelect,
    });

    let nextCursor: number | undefined;
    if (rows.length > take) {
      const nextItem = rows.pop();
      nextCursor = nextItem?.id;
    }

    const items = await withUserReviews(rows, user, asOwner, asModerator);
    return { items, nextCursor };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

/**
 * Tags on published Model3Ds listed to others, minus blocked browsing tags, ranked by usage count. Drives the chip row
 * above the /3d-models feed. Mirrors `tag.getAll` shape (id + name) but scoped
 * to the Model3D corpus so empty/irrelevant tags don't pollute the row.
 */
export const getModel3DTags = async ({ query, limit }: GetModel3DTagsInput) => {
  try {
    const blockedTagIds = (await getBlockedBrowsingTags()).map((t) => t.id);
    const rows = await dbRead.tagsOnModel3D.groupBy({
      by: ['tagId'],
      where: {
        tagId: { notIn: blockedTagIds },
        model3d: {
          status: Model3DStatus.Published,
          deletedAt: null,
          ...model3dListedToOthersWhere,
        },
      },
      _count: { tagId: true },
      orderBy: { _count: { tagId: 'desc' } },
      take: Math.min(limit, 200),
    });
    if (!rows.length) return { items: [] as { id: number; name: string; count: number }[] };

    const tags = await dbRead.tag.findMany({
      where: {
        id: { in: rows.map((r) => r.tagId) },
        ...(query ? { name: { contains: query, mode: 'insensitive' as const } } : {}),
      },
      select: { id: true, name: true },
    });
    const countById = new Map(rows.map((r) => [r.tagId, r._count.tagId]));
    const items = tags
      .map((t) => ({ id: t.id, name: t.name, count: countById.get(t.id) ?? 0 }))
      .sort((a, b) => b.count - a.count);
    return { items };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

/** Licenses available to assign to a Model3D. Seeded via migration. */
export const getModel3DLicenses = async () => {
  try {
    return await dbRead.model3DLicense.findMany({
      orderBy: [{ isCustom: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        description: true,
        allowCommercialUse: true,
        allowDerivatives: true,
        allowRedistribution: true,
        requireAttribution: true,
      },
    });
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

export const upsertModel3D = async ({
  input,
  user,
  asOwner = false,
}: {
  input: UpsertModel3DInput;
  user: SessionUser;
  /** `isSessionOrFullUserKey(ctx)`: the returned row keeps the caller's own held image. */
  asOwner?: boolean;
}) => {
  const isModerator = !!user.isModerator;
  const { id, tagIds, tagNames, generationParams, meta, ...data } = input;

  await throwOnBlockedUserContent(
    [data.name, data.description, data.licenseDetails, ...(await newTagNames(tagNames))],
    { isModerator, surface: 'model3d' }
  );

  // Resolve free-form tag names (creating any that don't exist yet under
  // TagTarget.Model3D) and merge with `tagIds`. Mirrors the article-form
  // tag flow so the edit page can ship a TagsInput with on-the-fly
  // tag creation. We dedupe per (lowercased) name + per id so a payload
  // mixing both sources yields a clean attach set.
  let resolvedTagIds: number[] | undefined = tagIds;
  if (tagNames?.length || tagIds) {
    const normalized = Array.from(
      new Set((tagNames ?? []).map((n) => n.trim().toLowerCase()).filter(Boolean))
    );
    let nameIds: number[] = [];
    if (normalized.length) {
      const existingByName = await dbWrite.tag.findMany({
        where: { name: { in: normalized } },
        select: { id: true, name: true },
      });
      const found = new Set(existingByName.map((t) => t.name));
      const toCreate = normalized.filter((n) => !found.has(n));
      let createdRows: { id: number; name: string }[] = [];
      if (toCreate.length) {
        await dbWrite.tag.createMany({
          // `TagTarget.Model3D` isn't in the generated Prisma client until the
          // hackathon migration is applied to dev — cast keeps the type
          // checker quiet while runtime still receives the correct enum value.
          data: toCreate.map((name) => ({ name, target: ['Model3D'] as TagTarget[] })),
          skipDuplicates: true,
        });
        createdRows = await dbWrite.tag.findMany({
          where: { name: { in: toCreate } },
          select: { id: true, name: true },
        });
      }
      nameIds = [...existingByName, ...createdRows].map((t) => t.id);
    }
    resolvedTagIds = Array.from(new Set([...(tagIds ?? []), ...nameIds]));
  }

  // Existing tags (e.g. `pokemon`, originally created with target `['Image']`)
  // get reused by name above — but their `target` array stays unchanged, so
  // downstream queries that filter by `Tag.target && '{Model3D}'` (the
  // picker autocomplete, category-tag lookups, search-index target filters)
  // won't surface them on future Model3Ds. Append `Model3D` to the target
  // array for every tag we're about to attach. The WHERE clause skips rows
  // that already carry it so we don't grow the array forever on resaves.
  if (resolvedTagIds?.length) {
    await dbWrite.$executeRaw`
      UPDATE "Tag"
      SET "target" = "target" || ARRAY['Model3D']::"TagTarget"[]
      WHERE "id" = ANY(${resolvedTagIds}::int[])
        AND NOT ('Model3D' = ANY("target"));
    `;
  }

  // Visibility changes (`status`) must go through the dedicated `publish` /
  // `unpublish` / moderation endpoints — those gate on thumbnail presence,
  // refresh the user-content cache, and emit the right notifications. We
  // strip `status` here for non-mods so a benign-looking upsert payload
  // can't quietly publish a draft.
  if (!isModerator) delete (data as Record<string, unknown>).status;

  // Only moderators set locks, on create as well as update.
  let lockedProperties: string[] | undefined = isModerator ? data.lockedProperties : undefined;
  let existing: { id: number; userId: number; lockedProperties: string[] } | null = null;
  if (id) {
    existing = await dbWrite.model3D.findUnique({
      where: { id },
      select: { id: true, userId: true, lockedProperties: true },
    });
    if (!existing) throw throwNotFoundError(`No 3D model with id ${id}`);
    if (!isModerator && existing.userId !== user.id) throw throwAuthorizationError();

    if (!isModerator) {
      const locked = new Set(existing.lockedProperties ?? []);
      // A moderator's rating was judged on the current thumbnail, so it pins that too.
      if (locked.has('nsfwLevel') && data.thumbnailImageId !== undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            "A moderator has rated this model, so its thumbnail can't be changed. Contact support if you need to change it.",
        });
      }
      for (const key of locked) delete (data as Record<string, unknown>)[key];
      // Non-mods can't change lockedProperties either.
      lockedProperties = undefined;
    }
  }

  // Moderators included: the thumbnail must be one of the model owner's images.
  let thumbnailNsfwLevel: number | undefined;
  if (data.thumbnailImageId != null) {
    const ownerId = existing?.userId ?? user.id;
    const image = await dbWrite.image.findUnique({
      where: { id: data.thumbnailImageId },
      select: { userId: true, nsfwLevel: true, postId: true },
    });
    // Unposted only: the thumbnail rating fast paths (updateModel3DNsfwLevelForThumbnailImage,
    // apps/moderator image-nsfw-level) skip posted images.
    if (!image || image.userId !== ownerId || image.postId != null)
      throw throwBadRequestError('Invalid thumbnail image.');
    await assertNotDealFileImages([data.thumbnailImageId], 'used here');
    thumbnailNsfwLevel = image.nsfwLevel;
  } else if (data.thumbnailImageId === null) {
    thumbnailNsfwLevel = 0;
  }
  // Rate from the new thumbnail in the same write, as updateModel3DNsfwLevels would, so a
  // published model is never served at the previous thumbnail's level while the job is queued.
  const ratingLocked = (lockedProperties ?? existing?.lockedProperties ?? []).includes('nsfwLevel');
  const nsfwLevel = ratingLocked ? undefined : thumbnailNsfwLevel;

  // nsfwLevel is derived from the thumbnail; the image-scan path only re-derives when the image changes.
  const queueNsfwRecomputeOnThumbnailChange = async (
    model3dId: number,
    tx: Prisma.TransactionClient
  ) => {
    if (data.thumbnailImageId === undefined) return;
    await enqueueJobs(
      [{ entityId: model3dId, entityType: EntityType.Model3D, type: JobQueueType.UpdateNsfwLevel }],
      tx
    );
  };

  const writeData: Prisma.Model3DUncheckedUpdateInput & Prisma.Model3DUncheckedCreateInput = {
    ...data,
    userId: existing?.userId ?? user.id,
    generationParams: (generationParams as Prisma.InputJsonValue) ?? undefined,
    meta: (meta as Prisma.InputJsonValue) ?? undefined,
    lockedProperties,
    ...(nsfwLevel !== undefined && { nsfwLevel }),
  } as Prisma.Model3DUncheckedUpdateInput & Prisma.Model3DUncheckedCreateInput;

  const guardRatingLock = !isModerator && data.thumbnailImageId !== undefined;

  try {
    if (id) {
      const updated = await dbWrite.$transaction(async (tx) => {
        // An owner's meta keeps the unpublish stamp, read under the row lock.
        if (meta != null && !isModerator) {
          const [locked] = await tx.$queryRaw<{ meta: unknown }[]>`
            SELECT meta FROM "Model3D" WHERE id = ${id} FOR UPDATE
          `;
          const stamp = unpublishStampOf(locked?.meta);
          if (Object.keys(stamp).length)
            writeData.meta = { ...withoutUnpublishStamp(meta), ...stamp } as Prisma.InputJsonObject;
        }
        const row = await tx.model3D.update({
          // A moderator may lock the rating after the lock read above; refuse rather than
          // swap the thumbnail under a locked rating.
          where: guardRatingLock ? { id, NOT: { lockedProperties: { has: 'nsfwLevel' } } } : { id },
          data: writeData,
          select: model3dDetailSelect,
        });

        if (resolvedTagIds !== undefined) {
          await tx.tagsOnModel3D.deleteMany({ where: { model3dId: id } });
          if (resolvedTagIds.length) {
            await tx.tagsOnModel3D.createMany({
              data: resolvedTagIds.map((tagId) => ({ model3dId: id, tagId })),
              skipDuplicates: true,
            });
          }
        }

        await queueNsfwRecomputeOnThumbnailChange(row.id, tx);
        return row;
      });
      return detailForDisplay(updated, user, asOwner);
    }

    // Create — name + licenseId are required (handled by zod). Status defaults to Draft.
    const created = await dbWrite.$transaction(async (tx) => {
      const row = await tx.model3D.create({
        data: writeData,
        select: model3dDetailSelect,
      });

      if (resolvedTagIds?.length) {
        await tx.tagsOnModel3D.createMany({
          data: resolvedTagIds.map((tagId) => ({ model3dId: row.id, tagId })),
          skipDuplicates: true,
        });
      }

      await queueNsfwRecomputeOnThumbnailChange(row.id, tx);
      return row;
    });

    return detailForDisplay(created, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (
      guardRatingLock &&
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2025'
    ) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'This model changed while you were saving. Reload it and try again.',
      });
    }
    throw throwDbError(error);
  }
};

export const publishModel3D = async ({
  input,
  user,
  asOwner = false,
}: {
  input: PublishModel3DInput;
  user: SessionUser;
  /** `isSessionOrFullUserKey(ctx)`: the returned row keeps the caller's own held image. */
  asOwner?: boolean;
}) => {
  const isModerator = !!user.isModerator;
  const existing = await dbWrite.model3D.findUnique({
    where: { id: input.id },
    select: {
      id: true,
      userId: true,
      status: true,
      name: true,
      thumbnailImageId: true,
      deletedAt: true,
    },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${input.id}`);
  if (!isModerator && existing.userId !== user.id) throw throwAuthorizationError();
  if (existing.deletedAt) throw throwBadRequestError('Cannot publish a deleted 3D model');
  // Drafts are materialized with a blank name (forces the user to name them);
  // publish is a separate mutation from the name-enforcing upsert, so guard the
  // name here too — otherwise a nameless draft could be published directly.
  if (!existing.name?.trim()) {
    throw throwBadRequestError('A name is required before publishing.');
  }
  if (!existing.thumbnailImageId) {
    throw throwBadRequestError('A thumbnail image is required before publishing.');
  }

  try {
    const updated = await dbWrite.$transaction(async (tx) => {
      const written = await publishModel3DRow(tx, { id: input.id, ownerOnly: !isModerator });
      if (!written)
        throw isModerator
          ? throwBadRequestError('Cannot publish a deleted 3D model')
          : throwAuthorizationError(MODERATOR_UNPUBLISHED);
      return tx.model3D.findUniqueOrThrow({ where: { id: input.id }, select: model3dDetailSelect });
    });
    await userContentOverviewCache.refresh(existing.userId);
    return detailForDisplay(updated, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const unpublishModel3D = async ({
  input,
  user,
  asOwner = false,
}: {
  input: UnpublishModel3DInput;
  user: SessionUser;
  /** `isSessionOrFullUserKey(ctx)`: the returned row keeps the caller's own held image. */
  asOwner?: boolean;
}) => {
  const isModerator = !!user.isModerator;
  const existing = await dbWrite.model3D.findUnique({
    where: { id: input.id },
    select: { id: true, userId: true, status: true, deletedAt: true },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${input.id}`);
  if (!isModerator && existing.userId !== user.id) throw throwAuthorizationError();
  if (existing.deletedAt) throw throwBadRequestError('Cannot unpublish a deleted 3D model');
  const stamp = isModerator && existing.userId !== user.id ? unpublishStamp(user.id) : null;

  try {
    const updated = await dbWrite.$transaction(async (tx) => {
      if (stamp) await stampModel3DUnpublished(tx, input.id, stamp);
      return tx.model3D.update({
        where: { id: input.id },
        data: { status: Model3DStatus.Unpublished },
        select: model3dDetailSelect,
      });
    });
    await userContentOverviewCache.refresh(existing.userId);
    return detailForDisplay(updated, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const deleteModel3D = async ({
  input,
  user,
}: {
  input: DeleteModel3DInput;
  user: SessionUser;
}) => {
  const isModerator = !!user.isModerator;
  const existing = await dbWrite.model3D.findUnique({
    where: { id: input.id },
    select: { id: true, userId: true, deletedAt: true },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${input.id}`);
  if (!isModerator && existing.userId !== user.id) throw throwAuthorizationError();
  if (existing.deletedAt) return existing; // idempotent

  try {
    const updated = await dbWrite.model3D.update({
      where: { id: input.id },
      data: {
        status: Model3DStatus.Deleted,
        deletedAt: new Date(),
        deletedBy: user.id,
      },
      select: { id: true, status: true, deletedAt: true, deletedBy: true },
    });
    await userContentOverviewCache.refresh(existing.userId);
    return updated;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// ---------------------------------------------------------------------------
// Account-level unpublish (ban / account delete)
// ---------------------------------------------------------------------------

/** Written by a moderator or the system when it unpublishes; an owner upsert keeps them. */
const UNPUBLISH_STAMP_KEYS = [
  'unpublishedReason',
  'customMessage',
  'unpublishedAt',
  'unpublishedBy',
] as const;
const MODERATOR_UNPUBLISHED = 'A moderator unpublished this 3D model.';

type MetaObject = Record<string, unknown>;
type RawWriter = Pick<Prisma.TransactionClient, '$executeRaw'>;
const asMetaObject = (meta: unknown): MetaObject =>
  meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as MetaObject) : {};

function withoutUnpublishStamp(meta: unknown): Prisma.InputJsonObject {
  const rest = { ...asMetaObject(meta) };
  for (const key of UNPUBLISH_STAMP_KEYS) delete rest[key];
  return rest as Prisma.InputJsonObject;
}

function unpublishStampOf(meta: unknown): MetaObject {
  const current = asMetaObject(meta);
  return Object.fromEntries(
    UNPUBLISH_STAMP_KEYS.filter((key) => key in current).map((key) => [key, current[key]])
  );
}

const unpublishStamp = (actorId: number) => ({
  unpublishedReason: 'other',
  unpublishedAt: new Date().toISOString(),
  unpublishedBy: actorId,
});

/** Merges an unpublish stamp into the row's `meta`, in SQL so a concurrent meta write is kept. */
export const stampModel3DUnpublished = (tx: RawWriter, id: number, stamp: MetaObject) =>
  tx.$executeRaw`
    UPDATE "Model3D"
    SET meta = ${asJsonbObjectSql('meta')} || ${JSON.stringify(stamp)}::jsonb, "updatedAt" = now()
    WHERE id = ${id}
  `;

/**
 * Publishes the row and drops its unpublish stamp. With `ownerOnly`, it writes nothing while the
 * row carries a stamp from anyone but its owner. Returns the rows written (0 or 1).
 */
export const publishModel3DRow = (
  tx: RawWriter,
  { id, ownerOnly }: { id: number; ownerOnly: boolean }
) =>
  tx.$executeRaw`
    UPDATE "Model3D" AS m
    SET
      status = 'Published'::"Model3DStatus",
      "publishedAt" = now(),
      meta = CASE WHEN jsonb_typeof(m.meta) = 'object'
        THEN m.meta - ${[...UNPUBLISH_STAMP_KEYS]}::text[] ELSE m.meta END,
      "updatedAt" = now()
    WHERE m.id = ${id} AND m."deletedAt" IS NULL
      ${ownerOnly ? Prisma.sql`AND NOT ${Prisma.raw(unpublishedByOtherSql('m'))}` : Prisma.empty}
  `;

/** The ban counterpart of `unpublishModel3D`, over every Published 3D model the account owns. */
export async function unpublishModel3DsOfBannedUser({
  userId,
  actorId,
}: {
  userId: number;
  actorId: number;
}) {
  const stamp = bannedUserUnpublishMeta({ actorId, unpublishedAt: new Date().toISOString() });
  const count = await dbWrite.$executeRaw`
    UPDATE "Model3D"
    SET
      status = 'Unpublished'::"Model3DStatus",
      meta = ${asJsonbObjectSql('meta')} || ${JSON.stringify(stamp)}::jsonb,
      "updatedAt" = now()
    WHERE "userId" = ${userId} AND status = 'Published'::"Model3DStatus" AND "deletedAt" IS NULL
  `;
  if (count) await userContentOverviewCache.refresh(userId);
  return count;
}

/** The account-delete counterpart of `deleteModel3D`, as a statement for `deleteUser`'s transaction. */
export const deleteModel3DsOfUserQuery = ({
  userId,
  actorId,
}: {
  userId: number;
  actorId: number;
}) =>
  dbWrite.model3D.updateMany({
    where: { userId, deletedAt: null },
    data: { status: Model3DStatus.Deleted, deletedAt: new Date(), deletedBy: actorId },
  });

// ---------------------------------------------------------------------------
// Moderation mutations (mod-only)
// ---------------------------------------------------------------------------

/**
 * Mod override of the (otherwise thumbnail-derived) Model3D nsfwLevel. Like a moderator's
 * image rating (`nsfwLevelLocked`), it always locks: `'nsfwLevel'` is added to
 * `lockedProperties`, so neither the batch recompute (`updateModel3DNsfwLevels`) nor the
 * owner (who then can't change the thumbnail) can move it. The `lock` input is ignored.
 *
 * Denormalized `Model3DMetric.nsfwLevel` is updated in lockstep.
 */
export const setModel3DNsfwLevel = async ({
  id,
  nsfwLevel,
  thumbnailImageId,
  user,
  asOwner = false,
}: SetModel3DNsfwLevelInput & { user: SessionUser; asOwner?: boolean }) => {
  if (!user.isModerator) throw throwAuthorizationError();

  const existing = await dbWrite.model3D.findUnique({
    where: { id },
    select: { id: true, userId: true, lockedProperties: true },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${id}`);

  const nextLocked = Array.from(new Set([...(existing.lockedProperties ?? []), 'nsfwLevel']));

  try {
    const updated = await dbWrite.$transaction(async (tx) => {
      // The lock pins this rating to the current thumbnail, so it must be the one judged.
      const row = await tx.model3D.update({
        where: { id, AND: [{ thumbnailImageId }] },
        data: { nsfwLevel, lockedProperties: nextLocked },
        select: model3dDetailSelect,
      });
      // Keep the denormalized metric row in sync. The metric row may not exist
      // for very new entities — upsert defensively.
      await tx.model3DMetric.updateMany({
        where: { model3dId: id },
        data: { nsfwLevel },
      });
      return row;
    });

    await userContentOverviewCache.refresh(existing.userId);

    return detailForDisplay(updated, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The thumbnail changed since you opened this model. Reload it and rate again.',
      });
    }
    throw throwDbError(error);
  }
};

const TOGGLEABLE_MODEL3D_FLAG_FIELDS = [
  'tosViolation',
  'poi',
  'minor',
  'nsfw',
  'unlisted',
] as const;
type ToggleableModel3DFlagField = (typeof TOGGLEABLE_MODEL3D_FLAG_FIELDS)[number];

/**
 * Flip a single moderation flag on a Model3D. Auto-locks the flipped field by
 * appending its name to `lockedProperties` so non-mod upserts can't override
 * the decision (see R8 in the plan).
 */
export const toggleModel3DFlag = async ({
  id,
  field,
  user,
  asOwner = false,
}: ToggleModel3DFlagInput & { user: SessionUser; asOwner?: boolean }) => {
  if (!user.isModerator) throw throwAuthorizationError();
  // Defensive — the zod enum already restricts this, but the cast below relies
  // on it so re-validate.
  if (!TOGGLEABLE_MODEL3D_FLAG_FIELDS.includes(field as ToggleableModel3DFlagField)) {
    throw throwBadRequestError(`Field "${field}" is not toggleable`);
  }

  const existing = await dbWrite.model3D.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      lockedProperties: true,
      tosViolation: true,
      poi: true,
      minor: true,
      nsfw: true,
      unlisted: true,
    },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${id}`);

  const currentValue = existing[field as ToggleableModel3DFlagField];
  const nextValue = !currentValue;
  const nextLocked = Array.from(new Set([...(existing.lockedProperties ?? []), field]));

  try {
    const updated = await dbWrite.model3D.update({
      where: { id },
      data: {
        [field]: nextValue,
        lockedProperties: nextLocked,
      },
      select: model3dDetailSelect,
    });

    await userContentOverviewCache.refresh(existing.userId);

    return detailForDisplay(updated, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

/**
 * Mod-only restore. Only valid for `Deleted` → `Unpublished` (clears
 * `deletedAt` + `deletedBy`) or `Unpublished` → `Published`. Drafts and
 * already-Published rows are no-ops at the input layer — reject with 400.
 */
export const restoreModel3D = async ({
  id,
  user,
  asOwner = false,
}: RestoreModel3DInput & { user: SessionUser; asOwner?: boolean }) => {
  if (!user.isModerator) throw throwAuthorizationError();

  const existing = await dbWrite.model3D.findUnique({
    where: { id },
    select: {
      id: true,
      userId: true,
      status: true,
      deletedAt: true,
      thumbnailImageId: true,
    },
  });
  if (!existing) throw throwNotFoundError(`No 3D model with id ${id}`);

  const isDeleted = existing.status === Model3DStatus.Deleted;
  const isUnpublished = existing.status === Model3DStatus.Unpublished;
  if (!isDeleted && !isUnpublished) {
    throw throwBadRequestError(
      `Cannot restore a 3D model in status "${existing.status}". Only Deleted or Unpublished rows can be restored.`
    );
  }

  // Two-step restore:
  //   Deleted     → Unpublished (clear deletedAt/deletedBy)
  //   Unpublished → Published
  // The first step leaves a moderator stamp, so only a moderator takes the second.
  try {
    const updated = await dbWrite.$transaction(async (tx) => {
      if (isDeleted) {
        await stampModel3DUnpublished(tx, id, unpublishStamp(user.id));
        // Unchecked, to null the `deletedBy` scalar FK directly.
        const data: Prisma.Model3DUncheckedUpdateInput = {
          status: Model3DStatus.Unpublished,
          deletedAt: null,
          deletedBy: null,
        };
        return tx.model3D.update({ where: { id }, data, select: model3dDetailSelect });
      }
      if (!(await publishModel3DRow(tx, { id, ownerOnly: false })))
        throw throwBadRequestError('Cannot publish a deleted 3D model');
      return tx.model3D.findUniqueOrThrow({ where: { id }, select: model3dDetailSelect });
    });

    await userContentOverviewCache.refresh(existing.userId);

    return detailForDisplay(updated, user, asOwner);
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// ---------------------------------------------------------------------------
// Signed download URLs
// ---------------------------------------------------------------------------

export const getModel3DFiles = async ({
  input,
  user,
  asModerator = false,
}: {
  input: GetModel3DFilesInput;
  user?: SessionUser | null;
  /** `actsAsModerator(ctx)`: another user's unpublished model's files are readable. */
  asModerator?: boolean;
}) => {
  const isModerator = asModerator;
  const model3d = await dbRead.model3D.findUnique({
    where: { id: input.id },
    select: {
      id: true,
      userId: true,
      files: {
        select: model3dFileSelect,
        orderBy: [
          { isPrimary: 'desc' },
          { id: 'asc' },
        ] as Prisma.Model3DFileOrderByWithRelationInput[],
      },
    },
  });
  if (!model3d) throw throwNotFoundError(`No 3D model with id ${input.id}`);

  if (!(await canServeModel3DById(input.id, { userId: user?.id, isModerator })))
    throw throwNotFoundError(`No 3D model with id ${input.id}`);

  // Sign each file URL. Two URL shapes can land in Model3DFile.url:
  //   - **Full URL** (e.g. https://civitai-media-uploads.s3.../key.glb) — this
  //     is what the test-seeder pipeline (and any client-side useS3Upload flow)
  //     stores. Presign directly against the bucket the URL points at; the
  //     delivery-worker doesn't know about every test/upload bucket so a raw
  //     URL would 401 in the browser.
  //   - **Key only** (e.g. `3d/<uuid>.glb`) — this is what the orchestrator
  //     PolyGen handler stores after `registerMediaLocation`. Resolve via
  //     delivery-worker / storage-resolver (existing legacy path).
  const files = await Promise.all(
    model3d.files.map(async (file) => {
      const isFullUrl = /^https?:\/\//i.test(file.url);
      try {
        if (isFullUrl) {
          const isB2 = isB2Url(file.url);
          const s3 = isB2 ? getUploadS3Client('b2') : getS3Client();
          // For B2 URLs, force the bucket so getGetUrl's parseKey fallback
          // (which strips it from the hostname) doesn't pick the wrong one.
          const bucket = isB2 ? getUploadBucket('b2') ?? undefined : undefined;
          const { url } = await getGetUrl(file.url, { s3, bucket, fileName: file.name });
          return { ...file, downloadUrl: url };
        }
        const { url } = await resolveDownloadUrl(file.id, file.url, file.name, {
          caller: 'model3d',
          actor: resolveActorFor(user),
        });
        return { ...file, downloadUrl: url };
      } catch {
        // TODO(model3d): surface re-presign failures to mods. For now we fall
        // back to the raw stored URL so the UI still has something to render.
        return { ...file, downloadUrl: file.url };
      }
    })
  );

  return { id: model3d.id, files };
};

// Resolve a post's linked Model3D in one round-trip — used by the
// "Posted to 3D Model" chip on the image viewers and the post-create page.
// Returns the minimal card payload (id + name + thumbnail) or null when the
// post isn't linked OR the viewer can't see the Model3D. The chip silently
// hides on null instead of surfacing a 404. Inlined here rather than calling
// `getModel3DById` so this service takes primitives (userId/isModerator)
// instead of a full session user.
export const getModel3DByPostId = async ({
  postId,
  userId,
  isModerator = false,
  asOwner = false,
  asModerator = false,
}: GetModel3DByPostIdInput & {
  userId?: number;
  isModerator?: boolean;
  asOwner?: boolean;
  asModerator?: boolean;
}) => {
  const post = await dbRead.post.findUnique({
    where: { id: postId },
    select: {
      model3d: {
        select: {
          id: true,
          name: true,
          userId: true,
          thumbnailImage: {
            select: {
              id: true,
              url: true,
              name: true,
              userId: true,
              nsfwLevel: true,
              modelRestricted: true,
              needsReview: true,
            },
          },
        },
      },
    },
  });
  const model3d = post?.model3d;
  if (!model3d) return null;

  if (!(await canServeModel3DById(model3d.id, { userId, isModerator }))) return null;

  const { thumbnailImage: thumbnail } = withServableImage(
    model3d,
    'thumbnailImage',
    userId,
    model3dView({ asOwner, asModerator })
  );
  return {
    id: model3d.id,
    name: model3d.name,
    thumbnailImage: thumbnail && { id: thumbnail.id, url: thumbnail.url, name: thumbnail.name },
  };
};

/** The id of the 3D model linked to a post, when `canServeModel3DById` would answer the viewer. */
export const getVisibleModel3DIdForPost = async ({
  postId,
  userId,
  isModerator = false,
}: {
  postId: number;
  userId?: number;
  isModerator?: boolean;
}): Promise<number | null> => {
  const post = await readPostModel3dViaKysely((await loadKyselyDb()).kyselyRead, postId);
  const id = post?.model3d?.id;
  if (!id) return null;
  const visible = await getVisibleModel3DIds({ model3dIds: [id], userId, isModerator });
  return visible.has(id) ? id : null;
};

/**
 * Of the 3D model ids an image page carries, the ones `canServeModel3DById` would answer, in one
 * query. A moderator keeps every id that exists.
 */
export const getVisibleModel3DIds = async ({
  model3dIds,
  userId,
  isModerator = false,
}: {
  model3dIds: number[];
  userId?: number;
  isModerator?: boolean;
}): Promise<Set<number>> => {
  const ids = [...new Set(model3dIds)];
  if (!ids.length) return new Set();
  const rows = await dbRead.model3D.findMany({
    where: { id: { in: ids }, ...(isModerator ? {} : model3dServableWhere(userId)) },
    select: { id: true, userId: true, poi: true },
  });
  return new Set(
    rows
      .filter((row) => isModerator || canViewPoiModel(row.poi, row.userId, { id: userId }))
      .map((row) => row.id)
  );
};

// ---------------------------------------------------------------------------
// Per-Model3D gallery moderation. Mirrors `model.gallerySettings` minus
// `pinnedPosts` + `level` (no version dimension, no level override for v1).
// Read returns expanded `{hiddenUsers, hiddenTags, hiddenImages}` so the
// existing `useApplyHiddenPreferences` consumer doesn't need a separate
// shape for model3d.
// ---------------------------------------------------------------------------
export const getModel3DGallerySettings = async ({
  id,
  user,
  asModerator = false,
}: {
  id: number;
  user?: SessionUser | null;
  asModerator?: boolean;
}) => {
  const row = await dbRead.model3D.findUnique({
    where: { id },
    select: { id: true, userId: true, gallerySettings: true },
  });
  if (!row) return null;
  if (!(await canServeModel3DById(id, { userId: user?.id, isModerator: asModerator }))) return null;
  const settings = (row.gallerySettings ?? {}) as Model3DGallerySettingsSchema;
  const { tags, users, images, posts } = settings;
  const [hiddenTags, hiddenUsers, creatorHiddenUserIds] = await Promise.all([
    tags && tags.length
      ? dbRead.tag.findMany({
          where: { id: { in: tags } },
          select: { id: true, name: true },
        })
      : [],
    users && users.length
      ? dbRead.user.findMany({
          where: { id: { in: users } },
          select: { id: true, username: true },
        })
      : [],
    getCreatorGalleryHiddenUserIds(row.userId),
  ]);
  return {
    hiddenTags,
    hiddenUsers,
    hiddenImages: images ?? [],
    hiddenPosts: posts ?? [],
    creatorHiddenUserIds,
  };
};

export const updateModel3DGallerySettings = async ({
  input,
  userId,
  isModerator = false,
}: {
  input: UpdateModel3DGallerySettingsInput;
  userId: number;
  isModerator?: boolean;
}) => {
  await dbWrite.$transaction(async (tx) => {
    const row = await lockModel3DGalleryRow(tx, input.id);
    if (row.userId !== userId && !isModerator) throw throwAuthorizationError();

    const next: Model3DGallerySettingsSchema | null = input.gallerySettings
      ? {
          users: input.gallerySettings.hiddenUsers.map((u) => u.id),
          tags: input.gallerySettings.hiddenTags.map((t) => t.id),
          images: input.gallerySettings.hiddenImages,
          // Written only by toggleModel3DGalleryPostHidden.
          posts: (row.gallerySettings as Model3DGallerySettingsSchema | null)?.posts,
        }
      : null;

    await tx.model3D.update({
      where: { id: input.id },
      data: {
        gallerySettings: (next as Prisma.InputJsonValue | null) ?? Prisma.JsonNull,
      },
    });
  });

  return { id: input.id, gallerySettings: input.gallerySettings };
};

/**
 * The 3D model's gallery settings, read under a row lock held for the rewrite that follows, so two
 * owner saves can't each rewrite from the same read and drop the other's change (as lockModelRow).
 */
async function lockModel3DGalleryRow(tx: Prisma.TransactionClient, id: number) {
  await tx.$queryRaw`SELECT id FROM "Model3D" WHERE id = ${id} FOR NO KEY UPDATE`;
  const row = await tx.model3D.findUnique({
    where: { id },
    select: { userId: true, gallerySettings: true },
  });
  if (!row) throw throwNotFoundError(`No 3D model with id ${id}`);
  return row;
}

/** As model.toggleGalleryPostHidden: a hidden post is kept as its id, never as its image ids. */
export const toggleModel3DGalleryPostHidden = async ({
  input: { id, postId, hidden },
  userId,
  isModerator = false,
}: {
  input: ToggleModel3DGalleryPostHiddenInput;
  userId: number;
  isModerator?: boolean;
}) => {
  // Showing a post also shows its images hidden one at a time. Read before the lock is taken.
  const postImageIds = hidden
    ? []
    : (await dbRead.image.findMany({ where: { postId }, select: { id: true } })).map(
        (image) => image.id
      );

  await dbWrite.$transaction(async (tx) => {
    const row = await lockModel3DGalleryRow(tx, id);
    if (row.userId !== userId && !isModerator) throw throwAuthorizationError();

    const stored = (row.gallerySettings ?? {}) as Model3DGallerySettingsSchema;
    const posts = (stored.posts ?? []).filter((x) => x !== postId);
    const next: Model3DGallerySettingsSchema = {
      ...stored,
      images: hidden ? stored.images : stored.images?.filter((x) => !postImageIds.includes(x)),
      posts: hidden ? [...posts, postId] : posts,
    };
    await tx.model3D.update({
      where: { id },
      data: { gallerySettings: next as Prisma.InputJsonValue },
    });
  });
};

// ---------------------------------------------------------------------------
// upsertModel3DFromWorkflow — orchestrator-side idempotent upsert by workflowId
// Called by the PolyGen workflow result handler (no SessionUser context).
// Creates the Model3D draft + Model3DFile rows in one transaction.
// Re-running on the same workflowId returns the existing row + files (no dups).
// ---------------------------------------------------------------------------
export const upsertModel3DFromWorkflow = async ({
  workflowId,
  userId,
  thumbnailImageId,
  sourceImageId,
  licenseId,
  generationParams,
  files,
}: {
  workflowId: string;
  userId: number;
  thumbnailImageId?: number;
  sourceImageId?: number;
  licenseId: number;
  generationParams: Prisma.InputJsonValue;
  files: Array<{
    name: string;
    url: string;
    format: string;
    sizeKB: number;
    isPrimary: boolean;
    /**
     * Variant discriminator — matches the column on Model3DFile. Omit
     * (or pass "primary") for the textured base mesh; the polygen
     * handler tags rigged / animated / walking / running variants here
     * so the `(model3dId, format, variant)` unique constraint can let
     * them coexist.
     */
    variant?: string;
  }>;
}): Promise<{ id: number; created: boolean }> => {
  const result = await dbWrite.$transaction(async (tx) => {
    const existing = await tx.model3D.findUnique({
      where: { workflowId },
      select: { id: true },
    });

    if (existing) {
      // Idempotent path: workflow re-delivery / handler retry.
      return { id: existing.id, created: false };
    }

    const created = await tx.model3D.create({
      data: {
        // Intentionally blank so the edit page forces the user to name the
        // model rather than skipping past a pre-filled placeholder.
        name: '',
        userId,
        workflowId,
        thumbnailImageId,
        sourceImageId,
        licenseId,
        generationParams,
        status: Model3DStatus.Draft,
      },
      select: { id: true },
    });

    if (files.length) {
      await tx.model3DFile.createMany({
        data: files.map((f) => ({
          model3dId: created.id,
          name: f.name,
          url: f.url,
          sizeKB: f.sizeKB,
          format: f.format,
          isPrimary: f.isPrimary,
          variant: f.variant ?? 'primary',
        })),
        skipDuplicates: true,
      });
    }

    return { id: created.id, created: true };
  });

  // Explicitly enqueue the freshly-created Model3D for nsfwLevel rollup.
  // Belt-and-suspenders with the scan-webhook path: the webhook also
  // enqueues when the thumbnail Image finishes scanning, but that path
  // depends on the Image's scan completing AFTER this row is committed
  // (otherwise the webhook's `findMany` race-misses). Enqueueing here
  // guarantees the row enters the cron pipeline at least once regardless
  // of which side completes first. `ON CONFLICT DO NOTHING` in
  // `enqueueJobs` makes the eventual double-enqueue a no-op.
  if (result.created) {
    await enqueueJobs([
      {
        entityId: result.id,
        entityType: EntityType.Model3D,
        type: JobQueueType.UpdateNsfwLevel,
      },
    ]);
  }

  return result;
};

// ---------------------------------------------------------------------------
// Related Posts ("Makes & Uses") + Review summary
// ---------------------------------------------------------------------------

/** Every post level (a combination of image levels, Blocked included) sharing a level with `level`. */
const postLevelsWithin = (level: number) =>
  Array.from({ length: 2 * NsfwLevel.Blocked - 1 }, (_, i) => i + 1).filter(
    (v) => (v & level) !== 0
  );

export type Model3DRelatedPost = AsyncReturnType<typeof getModel3DRelatedPosts>['items'][number];
export const getModel3DRelatedPosts = async ({
  input,
  user,
  browsingLevel = publicBrowsingLevelsFlag,
  asOwner = false,
  asModerator = false,
}: {
  input: GetModel3DRelatedPostsInput;
  user?: SessionUser | null;
  /** The viewer's resolved, capped level (`relatedPostsBrowsingLevel`); unset reads PG only. */
  browsingLevel?: number;
  /** `isSessionOrFullUserKey(ctx)`: the viewer's own cover is shown under a review hold. */
  asOwner?: boolean;
  /** `actsAsModerator(ctx)`: every post, and a cover under a minor hold. */
  asModerator?: boolean;
}) => {
  try {
    const { model3dId, limit, cursor } = input;
    const isModerator = asModerator;

    const model3d = await dbRead.model3D.findUnique({
      where: { id: model3dId },
      select: { id: true, userId: true },
    });
    if (!model3d) throw throwNotFoundError(`No 3D model with id ${model3dId}`);
    if (!(await canServeModel3DById(model3dId, { userId: user?.id, isModerator })))
      throw throwNotFoundError(`No 3D model with id ${model3dId}`);

    const viewerId = user?.id;

    // Visibility:
    //  - Moderators see every post; a cover held for review only if the hold is a minor one.
    //  - Everyone else sees published+public posts rated within their level AND their own posts
    //    (any state, so a user who just created a draft post linked to this
    //    model3d sees it on the page immediately, before they hit Publish).
    // A post's level is its images' combined level: it is listed when it shares a level with the
    // viewer's, as the post feed does, and an unrated post (0) never is; nor is one with no cover
    // the viewer may see. Blocked is never a level a viewer browses at.
    const level = onlySelectableLevels(browsingLevel);
    // The cover, for a post that is not the viewer's, as the feed shows images: scanned, within
    // their level, out of review, never blocked and not restricted by its base model.
    const coverGate: Prisma.ImageWhereInput = {
      AND: [imageNotRestrictedWhere()],
      ingestion: 'Scanned',
      nsfwLevel: { in: parseBitwiseBrowsingLevel(level) },
      needsReview: null,
      blockedFor: null,
      acceptableMinor: false,
      poi: false,
      minor: false,
    };
    const publishedClause: Prisma.PostWhereInput = {
      publishedAt: { lte: new Date() },
      availability: { not: 'Private' },
      nsfwLevel: { in: postLevelsWithin(level) },
      images: { some: coverGate },
    };
    const coverWhere: Prisma.ImageWhereInput = isModerator
      ? {
          AND: [
            imageNotRestrictedWhere({ viewerId }),
            notHeldForReviewWhere(undefined, { moderatorHoldsVisible: true }),
          ],
        }
      : viewerId
      ? {
          OR: [
            {
              userId: viewerId,
              AND: [
                ownerMediaAllowedWhere(),
                asOwner ? notHeldForReviewWhere(viewerId) : { needsReview: null },
              ],
            },
            coverGate,
          ],
        }
      : coverGate;
    const visibility: Prisma.PostWhereInput = isModerator
      ? {}
      : viewerId
      ? { OR: [publishedClause, { userId: viewerId }] }
      : publishedClause;

    const where: Prisma.PostWhereInput = {
      model3dId,
      ...visibility,
    };

    const take = Math.min(limit, 50);
    const items = await dbRead.post.findMany({
      take: take + 1,
      where,
      cursor: cursor ? { id: cursor } : undefined,
      orderBy: [{ publishedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      select: {
        id: true,
        title: true,
        userId: true,
        publishedAt: true,
        nsfwLevel: true,
        user: { select: userWithCosmeticsSelect },
        images: {
          where: coverWhere,
          take: 1,
          orderBy: { index: 'asc' },
          select: model3dImageSelect,
        },
      },
    });
    let nextCursor: number | undefined;
    if (items.length > take) {
      const nextItem = items.pop();
      nextCursor = nextItem?.id;
    }

    return {
      items: items.map((post) => ({ ...post, images: post.images.map((i) => forDisplay(i)!) })),
      nextCursor,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

export const getModel3DReviewSummary = async ({
  input,
  user,
  asModerator = false,
}: {
  input: GetModel3DReviewSummaryInput;
  user?: SessionUser | null;
  asModerator?: boolean;
}) => {
  try {
    if (
      !(await canServeModel3DById(input.model3dId, { userId: user?.id, isModerator: asModerator }))
    )
      throw throwNotFoundError(`No 3D model with id ${input.model3dId}`);
    // Pure thumbs system: clients compute % from `recommendedCount /
    // ratingCount`. The legacy `rating` 1-5 column was dropped in
    // migration `20260605120000_model3d_drop_legacy_rating`.
    const agg = await dbRead.model3DReview.aggregate({
      where: { model3dId: input.model3dId, exclude: false },
      _count: { _all: true },
    });
    const recommendedCount = await dbRead.model3DReview.count({
      where: { model3dId: input.model3dId, exclude: false, recommended: true },
    });
    return {
      ratingCount: agg._count._all,
      recommendedCount,
    };
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw throwDbError(error);
  }
};

// Local helper type to avoid circular-import issues with the global one.
type AsyncReturnType<T extends (...args: any) => Promise<any>> = T extends (
  ...args: any
) => Promise<infer R>
  ? R
  : never;
