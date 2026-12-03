import { usageLimits } from '~/shared/constants/usage-limits';
import * as z from 'zod';
import { rateLimit } from '~/server/middleware.trpc';
import { getOrchestratorToken } from '~/server/orchestrator/get-orchestrator-token';
import {
  getWatermarkCheckStatus,
  startWatermarkCheck,
} from '~/server/services/is-this-ai-watermark.service';
import { isFlagProtected, protectedProcedure, router } from '~/server/trpc';

// Cookie sessions only: a script with an API key could otherwise check files in bulk.
const watermarkCheckProcedure = protectedProcedure
  .meta({ blockApiKeys: true })
  .use(isFlagProtected('isThisAiWatermark'));

export const isThisAiRouter = router({
  checkWatermark: watermarkCheckProcedure
    .use(rateLimit(usageLimits('is-this-ai.watermark-checks')))
    .input(z.object({ uploadUrl: z.string().url() }))
    .mutation(({ input, ctx }) =>
      startWatermarkCheck({ userId: ctx.user.id, uploadUrl: input.uploadUrl })
    ),

  watermarkStatus: watermarkCheckProcedure
    .use(rateLimit(usageLimits('is-this-ai.watermark-status')))
    .input(z.object({ checkId: z.string().uuid() }))
    .query(async ({ input, ctx }) =>
      getWatermarkCheckStatus({
        userId: ctx.user.id,
        checkId: input.checkId,
        token: await getOrchestratorToken(ctx.user.id, ctx),
      })
    ),
});
