import { usageLimits } from '~/shared/constants/usage-limits';
import { rateLimit } from '~/server/middleware.trpc';
import { COMMENT_V3_RATE_LIMIT_KEY, commentRateLimits } from '~/server/schema/commentv3.schema';
import {
  featurePageCommentEditSchema,
  featurePageCommentReportSchema,
  featurePageCommentRetractSchema,
  featurePageCommentSchema,
  featurePageLiveCommentsSchema,
  featurePageLiveCountSchema,
  featurePageMineSchema,
  featurePageVoteSchema,
} from '~/server/schema/feature-pages.schema';
import {
  castFeaturePageVote,
  getMyFeaturePageVotes,
} from '~/server/services/feature-pages.service';
import {
  editFeaturePageComment,
  postFeaturePageComment,
  reportFeaturePageComment,
  retractFeaturePageComment,
} from '~/server/services/feature-pages/comments.service';
import {
  countLiveComments,
  FpLiveReadError,
  listLiveComments,
} from '~/server/services/feature-pages/live-read';
import { TRPCError } from '@trpc/server';
import {
  guardedProcedure,
  guardedProcedureAllowUnverifiedEmail,
  isFlagProtected,
  protectedProcedure,
  publicProcedure,
  router,
} from '~/server/trpc';

/** A relay or verify failure, without its detail (logged by the read). */
async function liveRead<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof FpLiveReadError)
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Comments are unavailable' });
    throw error;
  }
}

// Two `isFlagProtected` calls: one call with two flags passes when either is on. The list works
// signed out (the feature page's frame, fp-comments); the count stays signed in.
const liveReadProcedure = publicProcedure
  .meta({ blockApiKeys: true })
  .use(isFlagProtected('featurePages'))
  .use(isFlagProtected('featurePagesLiveRead'));
const liveCountProcedure = protectedProcedure
  .meta({ blockApiKeys: true })
  .use(isFlagProtected('featurePages'))
  .use(isFlagProtected('featurePagesLiveRead'));

// Votes rank the feature-request queue, so only verified-email accounts cast them (guardedProcedure).
// Comments and edits likewise, sharing the site's comment budget; reporting never needs it.
export const featurePagesRouter = router({
  vote: guardedProcedure
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePages'))
    .input(featurePageVoteSchema)
    .use(rateLimit(usageLimits('feedback.feature-votes')))
    .mutation(({ ctx, input }) => castFeaturePageVote(ctx.user.id, input)),

  mine: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePages'))
    .input(featurePageMineSchema)
    .use(rateLimit(usageLimits('feedback.feature-vote-reads')))
    .query(({ ctx, input }) => getMyFeaturePageVotes(ctx.user.id, input)),

  comment: guardedProcedure
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePagesDiscussion'))
    .input(featurePageCommentSchema)
    .use(rateLimit(commentRateLimits, undefined, { sharedKey: COMMENT_V3_RATE_LIMIT_KEY }))
    .mutation(({ ctx, input }) => postFeaturePageComment(ctx, input)),

  edit: guardedProcedure
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePagesDiscussion'))
    .input(featurePageCommentEditSchema)
    .use(rateLimit(commentRateLimits, undefined, { sharedKey: COMMENT_V3_RATE_LIMIT_KEY }))
    .mutation(({ ctx, input }) => editFeaturePageComment(ctx, input)),

  retract: protectedProcedure
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePagesDiscussion'))
    .input(featurePageCommentRetractSchema)
    .mutation(({ ctx, input }) => retractFeaturePageComment(ctx, input)),

  report: guardedProcedureAllowUnverifiedEmail
    .meta({ blockApiKeys: true })
    .use(isFlagProtected('featurePagesDiscussion'))
    .input(featurePageCommentReportSchema)
    .use(rateLimit(usageLimits('reports.feature-requests'), undefined, { onlyCountSuccess: true }))
    .mutation(({ ctx, input }) => reportFeaturePageComment(ctx, input)),

  // Read live from the data platform's connector. Nothing renders the count yet.
  comments: router({
    list: liveReadProcedure
      .input(featurePageLiveCommentsSchema)
      .use(rateLimit(usageLimits('feedback.feature-comment-list-reads')))
      .query(({ input, ctx }) =>
        liveRead(() => listLiveComments({ ...input, viewerId: ctx.user?.id }))
      ),
    count: liveCountProcedure
      .input(featurePageLiveCountSchema)
      .use(rateLimit(usageLimits('feedback.feature-comment-reads')))
      .query(({ input }) => liveRead(() => countLiveComments(input))),
  }),
});
