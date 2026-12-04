import { usageLimits } from '~/shared/constants/usage-limits';
import { rateLimit } from '~/server/middleware.trpc';
import {
  createPlatformFeedbackSchema,
  getPlatformFeedbackStatusSchema,
  listPlatformFeedbackChangesSchema,
} from '~/server/schema/platform-feedback.schema';
import {
  createPlatformFeedback,
  getPlatformFeedbackStatus,
  listPlatformFeedbackChanges,
} from '~/server/services/platform-feedback.service';
import { guardedProcedureAllowUnverifiedEmail, moderatorProcedure, router } from '~/server/trpc';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// `AppBlocksSubmit` is opt-in, so a token holding only ordinary scopes stays refused.
const agentTokenScope = { requiredScope: TokenScope.AppBlocksSubmit } as const;

export const PLATFORM_FEEDBACK_CREATE_RATE_LIMITS = usageLimits(
  'feedback.platform-hourly',
  'feedback.platform-daily'
);
export const PLATFORM_FEEDBACK_STATUS_RATE_LIMIT = usageLimits('feedback.platform-status-reads');

/** The generic `feedback.create` refuses the `apps-platform` area, so every row is written here. */
export const platformFeedbackRouter = router({
  create: guardedProcedureAllowUnverifiedEmail
    .meta(agentTokenScope)
    .use(rateLimit(PLATFORM_FEEDBACK_CREATE_RATE_LIMITS))
    .input(createPlatformFeedbackSchema)
    .mutation(({ ctx, input }) => createPlatformFeedback({ user: ctx.user, input })),

  getStatus: guardedProcedureAllowUnverifiedEmail
    .meta(agentTokenScope)
    .use(rateLimit(PLATFORM_FEEDBACK_STATUS_RATE_LIMIT))
    .input(getPlatformFeedbackStatusSchema)
    .query(({ ctx, input }) => getPlatformFeedbackStatus({ user: ctx.user, input })),

  /**
   * Read-only change feed for moderator tooling. No `.meta`: like every moderator procedure, a
   * token caller must hold a full-scope personal API key, so a scoped token is refused whatever
   * bits it carries, `AppBlocksSubmit` included.
   */
  listChanges: moderatorProcedure
    .input(listPlatformFeedbackChangesSchema)
    .query(({ input }) => listPlatformFeedbackChanges(input)),
});
