import type { Context, ProtectedContext } from '~/server/createContext';
import { deriveDomainCurrency } from '~/server/games/daily-challenge/challenge-currency';
import type {
  CheckCrucibleEntryEligibilitySchema,
  DismissJudgingPairSchema,
  RestoreJudgingEntrySchema,
  CreateEntryPostSchema,
  GetCrucibleEntriesSchema,
  CancelCrucibleSchema,
  TakeDownCrucibleSchema,
  RemoveCrucibleEntrySchema,
  OwnerRemoveCrucibleEntrySchema,
  GetFlaggedCrucibleEntriesSchema,
  ReviewFlaggedCrucibleEntrySchema,
  WithdrawCrucibleEntrySchema,
  UpdateCrucibleSchema,
  SetCrucibleStartingImagesSchema,
  GetCrucibleStartingImagesSchema,
  GetFeaturedCrucibleSchema,
  CreateCrucibleInputSchema,
  GetCrucibleByIdSchema,
  GetCrucibleRequiredModelsSchema,
  GetJudgingProgressSchema,
  GetJudgingStatusesSchema,
  GetCruciblesInfiniteSchema,
  GetJudgesCountSchema,
  GetJudgeStatsSchema,
  GetJudgingPairSchema,
  GetJudgingSuggestionsSchema,
  SubmitEntrySchema,
  SubmitVoteSchema,
  ToggleCrucibleFollowInput,
} from '~/server/schema/crucible.schema';
import { crucibleListSelect } from '~/server/selectors/crucible.selector';
import { isCrucibleImageWithheld } from '~/server/services/crucible-visibility.sql';
import {
  assertCanJudgeCrucible,
  getCrucibleCreateEligibility,
  getCrucibleJudgeEligibility,
} from '~/server/services/crucible-eligibility.service';
import { toggleCrucibleFollow } from '~/server/services/crucible-engagement.service';
import { setCrucibleStartingImages } from '~/server/services/crucible-starting-images.service';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { logToAxiom } from '~/server/logging/client';
import { isSessionOrFullUserKey } from '~/server/auth/full-user-credential';
import { actsAsModerator, credentialViewer } from '~/server/utils/image-media-visibility';
import {
  getFlaggedEntries,
  getReviewQueueRemovals,
  reviewFlaggedEntry,
} from '~/server/services/crucible-check-review';
import { boundExcludedUserIds } from '~/server/utils/excluded-user-ids';
import {
  checkCrucibleEntryEligibility,
  createCrucibleEntryPost,
  dismissJudgingPair,
  restoreJudgingEntry,
  cancelCrucible,
  removeCrucibleEntry,
  removeCrucibleEntryAsOwner,
  withdrawCrucibleEntry,
  updateCrucible,
  createCrucible,
  getCrucibleDetail,
  getCrucibleEntries,
  getCrucibleMinVotesToPlace,
  getCrucibleRequiredModels,
  getJudgingProgress,
  getJudgingStatuses,
  getCrucibles,
  getFeaturedCrucible,
  getCrucibleJudgesCount,
  getJudgeStats,
  getJudgingPair,
  getJudgingSuggestions,
  getUserActiveCrucibles,
  getUserCrucibleStats,
  isCrucibleHiddenByScan,
  isCrucibleTakenDownForViewer,
  takeDownCrucible,
  submitEntry,
  submitVote,
  blindJudgingPair,
  withEntryCounts,
  getAllBlockedCreatorIds,
  getBlockLists,
  getCrucibleStartingImagesForViewer,
} from '~/server/services/crucible.service';

/** Bounded for a `notIn`; on overflow the viewer's own block list is dropped first. */
const getBlockedCreatorIds = async (ctx: Context) => {
  const { blockedBy, blocked } = await getBlockLists(credentialViewer(ctx));
  return boundExcludedUserIds([], blockedBy, blocked);
};

const blockedCreatorIdsFor = (ctx: Context) => getAllBlockedCreatorIds(credentialViewer(ctx));

export const getInfiniteCruciblesHandler = async ({
  input,
  ctx,
}: {
  input: GetCruciblesInfiniteSchema;
  ctx: Context;
}) => {
  const excludedUserIds = await getBlockedCreatorIds(ctx);
  const { items, nextCursor } = await getCrucibles({
    input,
    select: crucibleListSelect,
    excludedUserIds,
    isModerator: actsAsModerator(ctx),
    viewerId: ctx.user?.id,
    isGreen: !!ctx.features?.isGreen,
    ownRowsExempt: isSessionOrFullUserKey(ctx),
  });
  return { items: await withEntryCounts(items), nextCursor };
};

type CheckedImageFields = {
  needsReview?: unknown;
  tosViolation?: unknown;
  blockedFor?: unknown;
  minor?: unknown;
  acceptableMinor?: unknown;
  poi?: unknown;
};

/** The images' review and cover fields decide visibility on the server; they never reach the client. */
const withoutCheckedFields = <I extends CheckedImageFields>({
  needsReview: _review,
  tosViolation: _tos,
  blockedFor: _blocked,
  minor: _minor,
  acceptableMinor: _acceptable,
  poi: _poi,
  ...image
}: I) => image;

const withoutCoverReview = <
  I extends CheckedImageFields,
  H extends CheckedImageFields,
  T extends { image: I | null; heroImage?: H | null }
>(
  crucible: T | null
) => {
  if (!crucible) return crucible;
  const heroImage = crucible.heroImage
    ? withoutCheckedFields(crucible.heroImage)
    : crucible.heroImage;
  if (!crucible.image) return { ...crucible, heroImage } as T & { image: null };
  return { ...crucible, image: withoutCheckedFields(crucible.image), heroImage };
};

export const getCrucibleByIdHandler = async (args: {
  input: GetCrucibleByIdSchema;
  ctx: Context;
}) => withoutCoverReview(await crucibleForViewer(args));

const crucibleForViewer = async ({
  input,
  ctx,
}: {
  input: GetCrucibleByIdSchema;
  ctx: Context;
}) => {
  const crucible = await getCrucibleDetail({
    id: input.id,
    userId: ctx.user?.id,
    isModerator: actsAsModerator(ctx),
    asOwner: isSessionOrFullUserKey(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
  const viewer = { viewerId: ctx.user?.id, isModerator: actsAsModerator(ctx) };
  if (crucible && isCrucibleTakenDownForViewer(crucible, viewer)) {
    // Its owner sees why it was removed, not what was removed.
    if (crucible.userId !== viewer.viewerId) return null;
    return {
      ...crucible,
      description: null,
      image: null,
      heroImage: null,
      viewerEntries: [],
      prizeWinners: [],
      managedStartingImages: null,
    };
  }
  if (crucible?.hiddenByScan) return null;
  // On green a non-SFW crucible is returned so the page can point to the mature site; its adult
  // text stays off green.
  const canPreview = actsAsModerator(ctx) || crucible?.userId === ctx.user?.id;
  // The crucible still shows; a withheld background falls back to the cover.
  const withheld = (image: Parameters<typeof isCrucibleImageWithheld>[0] | null | undefined) =>
    !!crucible &&
    !!image &&
    isCrucibleImageWithheld(image, {
      ownerId: crucible.userId,
      viewerId: ctx.user?.id,
      isModerator: actsAsModerator(ctx),
    });
  const withheldHero = withheld(crucible?.heroImage);
  const withheldCover = withheld(crucible?.image);
  const served =
    crucible && (withheldHero || withheldCover)
      ? {
          ...crucible,
          ...(withheldHero ? { heroImage: null } : {}),
          ...(withheldCover ? { image: null, imageId: null } : {}),
        }
      : crucible;
  if (served && ctx.features?.isGreen && served.textNsfw && !canPreview)
    return { ...served, name: 'Crucible', description: null };
  return served;
};

export const createCrucibleHandler = async ({
  input,
  ctx,
}: {
  input: CreateCrucibleInputSchema;
  ctx: ProtectedContext;
}) => {
  if (input.startingImages?.length && !ctx.features?.crucibleStartingImages)
    throw throwAuthorizationError('Starting images are not available to you yet.');
  return createCrucible({
    ...input,
    userId: ctx.user.id,
    isModerator: actsAsModerator(ctx),
    buzzType: deriveDomainCurrency(!!ctx.features?.isGreen),
  });
};

export const getCrucibleEntriesHandler = async ({
  input,
  ctx,
}: {
  input: GetCrucibleEntriesSchema;
  ctx: Context;
}) => {
  return getCrucibleEntries({
    ...input,
    userId: ctx.user?.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
};

export const getRequiredModelsHandler = async ({
  input,
  ctx,
}: {
  input: GetCrucibleRequiredModelsSchema;
  ctx: Context;
}) =>
  getCrucibleRequiredModels({
    crucibleId: input.id,
    browsingLevel: input.browsingLevel,
    viewer: {
      viewerId: ctx.user?.id,
      isModerator: actsAsModerator(ctx),
      isGreen: !!ctx.features?.isGreen,
      blockedCreatorIds: await blockedCreatorIdsFor(ctx),
    },
  });

export const getMinVotesToPlaceHandler = async ({
  input,
  ctx,
}: {
  input: GetCrucibleByIdSchema;
  ctx: ProtectedContext;
}) =>
  getCrucibleMinVotesToPlace({
    crucibleId: input.id,
    viewer: {
      viewerId: ctx.user.id,
      isModerator: actsAsModerator(ctx),
      isGreen: !!ctx.features?.isGreen,
      blockedCreatorIds: await blockedCreatorIdsFor(ctx),
    },
  });

export const createEntryPostHandler = async ({
  input,
  ctx,
}: {
  input: CreateEntryPostSchema;
  ctx: ProtectedContext;
}) => {
  return createCrucibleEntryPost({
    ...input,
    userId: ctx.user.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
};

export const checkEntryEligibilityHandler = async ({
  input,
  ctx,
}: {
  input: CheckCrucibleEntryEligibilitySchema;
  ctx: ProtectedContext;
}) => {
  return checkCrucibleEntryEligibility({
    ...input,
    userId: ctx.user.id,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
};

export const submitEntryHandler = async ({
  input,
  ctx,
}: {
  input: SubmitEntrySchema;
  ctx: ProtectedContext;
}) => {
  return submitEntry({
    ...input,
    userId: ctx.user.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
};

export const getJudgingPairHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgingPairSchema;
  ctx: ProtectedContext;
}) => {
  await assertCanJudgeCrucible({ userId: ctx.user.id, isModerator: actsAsModerator(ctx) });
  const pair = await getJudgingPair({
    ...input,
    userId: ctx.user.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });

  return blindJudgingPair(pair);
};

export const getJudgingProgressHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgingProgressSchema;
  ctx: ProtectedContext;
}) =>
  getJudgingProgress({
    ...input,
    userId: ctx.user.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });

export const getJudgingStatusesHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgingStatusesSchema;
  ctx: ProtectedContext;
}) =>
  getJudgingStatuses({
    ...input,
    userId: ctx.user.id,
    isGreen: !!ctx.features?.isGreen,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });

export const submitVoteHandler = async ({
  input,
  ctx,
}: {
  input: SubmitVoteSchema;
  ctx: ProtectedContext;
}) => {
  await assertCanJudgeCrucible({ userId: ctx.user.id, isModerator: actsAsModerator(ctx) });
  return submitVote({
    ...input,
    userId: ctx.user.id,
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
};

export const dismissJudgingPairHandler = async ({
  input,
  ctx,
}: {
  input: DismissJudgingPairSchema;
  ctx: ProtectedContext;
}) => {
  await assertCanJudgeCrucible({ userId: ctx.user.id, isModerator: actsAsModerator(ctx) });
  return dismissJudgingPair({ ...input, userId: ctx.user.id });
};

export const restoreJudgingEntryHandler = async ({
  input,
  ctx,
}: {
  input: RestoreJudgingEntrySchema;
  ctx: ProtectedContext;
}) => {
  await assertCanJudgeCrucible({ userId: ctx.user.id, isModerator: actsAsModerator(ctx) });
  return restoreJudgingEntry({ ...input, userId: ctx.user.id });
};

export const cancelCrucibleHandler = async ({
  input,
  ctx,
}: {
  input: CancelCrucibleSchema;
  ctx: ProtectedContext;
}) => {
  const result = await cancelCrucible({
    ...input,
    userId: ctx.user.id,
    isModerator: actsAsModerator(ctx),
  });
  if (result.failedRefunds.length)
    logToAxiom({
      type: 'error',
      name: 'crucible-cancel-refund-failed',
      message: `Crucible ${input.id} was cancelled but ${result.failedRefunds.length} refund(s) failed; cancel it again to finish.`,
      crucibleId: input.id,
      userId: ctx.user.id,
      failedRefunds: result.failedRefunds,
    });
  return result;
};

export const takeDownCrucibleHandler = async ({
  input,
  ctx,
}: {
  input: TakeDownCrucibleSchema;
  ctx: ProtectedContext;
}) => {
  const result = await takeDownCrucible({ ...input, moderatorId: ctx.user.id });
  if (result.failedRefunds.length)
    logToAxiom({
      type: 'error',
      name: 'crucible-takedown-refund-failed',
      message: `Crucible ${input.id} was taken down but ${result.failedRefunds.length} refund(s) failed; take it down again to finish.`,
      crucibleId: input.id,
      userId: ctx.user.id,
      failedRefunds: result.failedRefunds,
    });
  return result;
};

export const removeCrucibleEntryHandler = ({
  input,
  ctx,
}: {
  input: RemoveCrucibleEntrySchema;
  ctx: ProtectedContext;
}) => removeCrucibleEntry({ ...input, moderatorId: ctx.user.id });

export const ownerRemoveCrucibleEntryHandler = ({
  input,
  ctx,
}: {
  input: OwnerRemoveCrucibleEntrySchema;
  ctx: ProtectedContext;
}) => removeCrucibleEntryAsOwner({ ...input, ownerId: ctx.user.id });

export const getFlaggedCrucibleEntriesHandler = async ({
  input,
  ctx,
}: {
  input: GetFlaggedCrucibleEntriesSchema;
  ctx: ProtectedContext;
}) => {
  const isModerator = actsAsModerator(ctx);
  const result = await getFlaggedEntries({
    ...input,
    browsingLevel: input.browsingLevel ?? ctx.user.browsingLevel,
    userId: ctx.user.id,
    isModerator,
    isGreen: !!ctx.features?.isGreen,
  });
  // Not gated on the queue flag: moderators still need the log after the queue is turned off.
  const removals =
    isModerator && input.crucibleId ? await getReviewQueueRemovals(input.crucibleId) : undefined;
  return { ...result, removals };
};

export const reviewFlaggedCrucibleEntryHandler = ({
  input,
  ctx,
}: {
  input: ReviewFlaggedCrucibleEntrySchema;
  ctx: ProtectedContext;
}) => reviewFlaggedEntry({ ...input, userId: ctx.user.id, isModerator: actsAsModerator(ctx) });

export const withdrawCrucibleEntryHandler = ({
  input,
  ctx,
}: {
  input: WithdrawCrucibleEntrySchema;
  ctx: ProtectedContext;
}) => withdrawCrucibleEntry({ ...input, userId: ctx.user.id });

export const updateCrucibleHandler = async ({
  input,
  ctx,
}: {
  input: UpdateCrucibleSchema;
  ctx: ProtectedContext;
}) => {
  return updateCrucible({ ...input, userId: ctx.user.id, isModerator: actsAsModerator(ctx) });
};

export const getCrucibleStartingImagesHandler = async ({
  input,
  ctx,
}: {
  input: GetCrucibleStartingImagesSchema;
  ctx: Context;
}) =>
  getCrucibleStartingImagesForViewer({
    ...input,
    userId: ctx.user?.id,
    isModerator: actsAsModerator(ctx),
    isGreen: !!ctx.features?.isGreen,
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });

export const setCrucibleStartingImagesHandler = ({
  input,
  ctx,
}: {
  input: SetCrucibleStartingImagesSchema;
  ctx: ProtectedContext;
}) =>
  setCrucibleStartingImages({ ...input, userId: ctx.user.id, isModerator: actsAsModerator(ctx) });

export const getCreateEligibilityHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  return getCrucibleCreateEligibility(ctx.user.id);
};

export const getJudgeEligibilityHandler = async ({ ctx }: { ctx: ProtectedContext }) =>
  getCrucibleJudgeEligibility({ userId: ctx.user.id, isModerator: actsAsModerator(ctx) });

export const getUserCrucibleStatsHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  return getUserCrucibleStats({ userId: ctx.user.id });
};

export const getUserActiveCruciblesHandler = async ({ ctx }: { ctx: ProtectedContext }) => {
  return getUserActiveCrucibles({
    userId: ctx.user.id,
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
    site: { isGreen: !!ctx.features?.isGreen, isModerator: actsAsModerator(ctx) },
    asOwner: isSessionOrFullUserKey(ctx),
    asModerator: actsAsModerator(ctx),
  });
};

export const getFeaturedCrucibleHandler = async ({
  input,
  ctx,
}: {
  input: GetFeaturedCrucibleSchema;
  ctx: Context;
}) => {
  const excludedUserIds = await getBlockedCreatorIds(ctx);
  return getFeaturedCrucible({
    excludedUserIds,
    browsingLevel: input.browsingLevel,
    isGreen: !!ctx.features?.isGreen,
    isLoggedIn: !!ctx.user,
  });
};

export const getJudgesCountHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgesCountSchema;
  ctx: Context;
}) => {
  const count = await getCrucibleJudgesCount({
    crucibleId: input.crucibleId,
    viewer: {
      isModerator: actsAsModerator(ctx),
      blockedCreatorIds: await blockedCreatorIdsFor(ctx),
    },
  });

  return { count };
};

export const getJudgeStatsHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgeStatsSchema;
  ctx: ProtectedContext;
}) => {
  return getJudgeStats({ userId: ctx.user.id, crucibleId: input.crucibleId });
};

export const getJudgingSuggestionsHandler = async ({
  input,
  ctx,
}: {
  input: GetJudgingSuggestionsSchema;
  ctx: ProtectedContext;
}) => {
  const excludedUserIds = await getBlockedCreatorIds(ctx);
  return getJudgingSuggestions({
    ...input,
    userId: ctx.user.id,
    excludedUserIds,
    isGreen: !!ctx.features?.isGreen,
  });
};

export const toggleCrucibleFollowHandler = async ({
  input,
  ctx,
}: {
  input: ToggleCrucibleFollowInput;
  ctx: ProtectedContext;
}) =>
  toggleCrucibleFollow({
    ...input,
    userId: ctx.user.id,
    isModerator: actsAsModerator(ctx),
    blockedCreatorIds: await blockedCreatorIdsFor(ctx),
  });
