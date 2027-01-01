import * as z from 'zod';
import { PG_INT4_MAX } from '~/server/common/constants';
import {
  addSimpleImagePostHandler,
  bulkSaveItemsHandler,
  collectionItemsInfiniteHandler,
  deleteUserCollectionHandler,
  enableCollectionYoutubeSupportHandler,
  followHandler,
  getAllCollectionsInfiniteHandler,
  getAllUserCollectionsHandler,
  getCollectionByIdHandler,
  getCollectionEntryCountHandler,
  getPermissionDetailsHandler,
  getUserCollectionItemsByItemHandler,
  joinCollectionAsManagerHandler,
  removeCollectionItemHandler,
  saveItemHandler,
  setCollectionArchivedHandler,
  setCollectionItemNsfwLevelHandler,
  setItemScoreHandler,
  unfollowHandler,
  updateCollectionCoverImageHandler,
  updateCollectionItemsStatusHandler,
  upsertCollectionHandler,
} from '~/server/controllers/collection.controller';
import { dbRead } from '~/server/db/client';
import { getPublicCollectionsByImage } from '~/server/services/image-public-collections.service';
import { getCollectionFollowerReader } from '~/server/services/collection-followers.service';
import { assertSessionOrFullUserKey } from '~/server/services/oauth/enforce-token-scope';
import { getPublicCollectionsByImageSchema } from '~/server/schema/collection.schema';
import { isMemberSessionTier } from '~/shared/utils/buzz-membership';
import type { GetByIdInput } from '~/server/schema/base.schema';
import { getByIdSchema } from '~/server/schema/base.schema';
import {
  addSimpleImagePostInput,
  bulkSaveCollectionItemsInput,
  enableCollectionYoutubeSupportInput,
  followCollectionInputSchema,
  getAllCollectionItemsSchema,
  getAllCollectionsInfiniteSchema,
  getAllUserCollectionsInputSchema,
  getCollectionPermissionDetails,
  getUserCollectionItemsByItemSchema,
  removeCollectionItemInput,
  saveCollectionItemInputSchema,
  setCollectionArchivedInput,
  setCollectionItemNsfwLevelInput,
  setItemScoreInput,
  updateCollectionCoverImageInput,
  updateCollectionItemsStatusInput,
  upsertCollectionInput,
  setCollectionAiReviewInput,
} from '~/server/schema/collection.schema';
import {
  inviteCollaboratorInput,
  removeCollaboratorInput,
  respondToInviteInput,
  updateCollaboratorRoleInput,
} from '~/server/schema/collection-collaborator.schema';
import {
  getCollectionAiReview,
  getCollectionAiReviewDefaultPrompt,
  setCollectionAiReview,
} from '~/server/services/collection.service';
import {
  getCollaborators,
  getMyInvites,
  inviteCollaborator,
  removeCollaborator,
  respondToInvite,
  updateCollaboratorRole,
} from '~/server/services/collection-collaborator.service';
import {
  guardedProcedure,
  isFlagProtected,
  middleware,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
  router,
} from '~/server/trpc';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { getYoutubeAuthUrl } from '~/server/youtube/client';
import { TokenScope } from '~/shared/constants/token-scope.constants';

const isOwnerOrModerator = middleware(async ({ ctx, next, input = {} }) => {
  if (!ctx.user) throw throwAuthorizationError();

  const { id } = input as { id: number };

  const userId = ctx.user.id;
  let ownerId = userId;
  if (id) {
    const isModerator = ctx?.user?.isModerator;
    ownerId = (await dbRead.collection.findUnique({ where: { id } }))?.userId ?? 0;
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

export const collectionRouter = router({
  getPublicByImage: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getPublicCollectionsByImageSchema)
    .use(isFlagProtected('imageDetailSidebarV2'))
    .query(({ input, ctx }) => getPublicCollectionsByImage({ ...input, ctx })),
  getInfinite: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getAllCollectionsInfiniteSchema)
    .use(isFlagProtected('profileCollections'))
    .query(getAllCollectionsInfiniteHandler),
  getAllUser: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getAllUserCollectionsInputSchema)
    .use(isFlagProtected('collections'))
    .query(getAllUserCollectionsHandler),
  getById: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getByIdSchema)
    .use(isFlagProtected('collections'))
    .query(getCollectionByIdHandler),
  getFollowerCount: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .use(isFlagProtected('collections'))
    .input(z.object({ id: z.int().positive().max(PG_INT4_MAX) }))
    .query(async ({ input, ctx }) => {
      assertSessionOrFullUserKey(ctx);
      const followers = await getCollectionFollowerReader(input.id, ctx.user.id);
      return followers.count();
    }),
  getFollowers: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .use(isFlagProtected('collections'))
    .input(
      z.object({
        id: z.int().positive().max(PG_INT4_MAX),
        cursor: z.int().positive().max(PG_INT4_MAX).optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      assertSessionOrFullUserKey(ctx);
      const followers = await getCollectionFollowerReader(input.id, ctx.user.id);
      return followers.list(input.cursor);
    }),
  // Authorized in `upsertCollection` rather than here: a Manager may edit name, description and
  // cover, but the service strips `read`/`write`/`mode` for anyone who isn't the owner. An
  // ownership middleware in front of it would refuse the whole edit instead.
  upsert: guardedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(upsertCollectionInput)
    .mutation(upsertCollectionHandler),
  updateCoverImage: guardedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(updateCollectionCoverImageInput)
    .mutation(updateCollectionCoverImageHandler),
  saveItem: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(saveCollectionItemInputSchema)
    .use(isFlagProtected('collections'))
    .mutation(saveItemHandler),
  follow: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(followCollectionInputSchema)
    .use(isFlagProtected('collections'))
    .mutation(followHandler),
  unfollow: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(followCollectionInputSchema)
    .use(isFlagProtected('collections'))
    .mutation(unfollowHandler),
  getUserCollectionItemsByItem: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getUserCollectionItemsByItemSchema)
    .use(isFlagProtected('collections'))
    .query(getUserCollectionItemsByItemHandler),
  getAllCollectionItems: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getAllCollectionItemsSchema)
    .use(isFlagProtected('collections'))
    .query(collectionItemsInfiniteHandler),
  updateCollectionItemsStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(updateCollectionItemsStatusInput)
    .use(isFlagProtected('collections'))
    .mutation(updateCollectionItemsStatusHandler),
  // Moderator-only rather than collection MANAGE: the prompt becomes an LLM system prompt, and
  // reviews cost us money.
  setAiReview: moderatorProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(setCollectionAiReviewInput)
    .use(isFlagProtected('collectionAiReview'))
    .mutation(({ input }) => setCollectionAiReview(input)),
  getAiReviewDefaultPrompt: moderatorProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .use(isFlagProtected('collectionAiReview'))
    .query(() => getCollectionAiReviewDefaultPrompt()),
  getAiReview: moderatorProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getByIdSchema)
    .use(isFlagProtected('collectionAiReview'))
    .query(({ input }) => getCollectionAiReview(input.id)),
  delete: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(getByIdSchema)
    .use(isFlagProtected('collections'))
    .use(isOwnerOrModerator)
    .mutation(deleteUserCollectionHandler),
  setArchived: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(setCollectionArchivedInput)
    .use(isFlagProtected('collections'))
    .use(isOwnerOrModerator)
    .mutation(setCollectionArchivedHandler),
  bulkSaveItems: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(bulkSaveCollectionItemsInput)
    .use(isFlagProtected('collections'))
    .mutation(bulkSaveItemsHandler),
  addSimpleImagePost: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(addSimpleImagePostInput)
    .use(isFlagProtected('collections'))
    .mutation(addSimpleImagePostHandler),
  getPermissionDetails: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getCollectionPermissionDetails)
    .use(isFlagProtected('collections'))
    .query(getPermissionDetailsHandler),
  removeFromCollection: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(removeCollectionItemInput)
    .use(isFlagProtected('collections'))
    .mutation(removeCollectionItemHandler),
  setItemScore: guardedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(setItemScoreInput)
    .use(isFlagProtected('collections'))
    .mutation(setItemScoreHandler),
  updateCollectionItemNSFWLevel: guardedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(setCollectionItemNsfwLevelInput)
    .use(isFlagProtected('collections'))
    .mutation(setCollectionItemNsfwLevelHandler),
  getYoutubeAuthUrl: moderatorProcedure
    .input(getByIdSchema)
    .mutation(({ input }: { input: GetByIdInput }) => {
      return getYoutubeAuthUrl({
        redirectUri: `/collections/youtube/auth`,
        collectionId: input.id,
      });
    }),
  enableYoutubeSupport: moderatorProcedure
    .input(enableCollectionYoutubeSupportInput)
    .mutation(enableCollectionYoutubeSupportHandler),
  getEntryCount: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getByIdSchema)
    .query(getCollectionEntryCountHandler),
  joinCollectionAsManager: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(getByIdSchema)
    .mutation(joinCollectionAsManagerHandler),
  inviteCollaborator: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(inviteCollaboratorInput)
    .mutation(({ input, ctx }) =>
      inviteCollaborator({
        ...input,
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        isMember: isMemberSessionTier(ctx.user.tier),
      })
    ),
  respondToInvite: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(respondToInviteInput)
    .mutation(({ input, ctx }) => respondToInvite({ ...input, userId: ctx.user.id })),
  updateCollaboratorRole: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(updateCollaboratorRoleInput)
    .mutation(({ input, ctx }) =>
      updateCollaboratorRole({ ...input, userId: ctx.user.id, isModerator: ctx.user.isModerator })
    ),
  removeCollaborator: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(removeCollaboratorInput)
    .mutation(({ input, ctx }) =>
      removeCollaborator({ ...input, userId: ctx.user.id, isModerator: ctx.user.isModerator })
    ),
  getCollaborators: publicProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .input(getByIdSchema)
    .query(({ input, ctx }) =>
      getCollaborators({
        collectionId: input.id,
        userId: ctx.user?.id,
        isModerator: ctx.user?.isModerator,
      })
    ),
  getMyInvites: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsRead })
    .query(({ ctx }) => getMyInvites({ userId: ctx.user.id })),
});
