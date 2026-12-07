import { usageLimits } from '~/shared/constants/usage-limits';
import { timeSemanticSearch } from '~/server/metrics/semantic-search.metrics';
import { rateLimit } from '~/server/middleware.trpc';
import { semanticModel3DSearchSchema } from '~/server/schema/semantic-model3d-search.schema';
import { searchSemanticModels3D } from '~/server/services/semantic-model3d-search.service';
import { isFlagProtected, publicProcedure, router } from '~/server/trpc';
import { refuseProfaneSearch } from '~/server/utils/refuse-profane-search';
import { actsAsModerator } from '~/server/utils/image-media-visibility';

export const semanticModel3DSearchRouter = router({
  search: publicProcedure
    .use(timeSemanticSearch('models3d'))
    .use(isFlagProtected('semanticModel3DSearch'))
    // Signed-out visitors share an IP bucket, so theirs is lower.
    .use(rateLimit(usageLimits('search.semantic-signed-out', 'search.semantic')))
    .input(semanticModel3DSearchSchema)
    .use(refuseProfaneSearch)
    .query(async ({ input, ctx }) => {
      const started = Date.now();
      const result = await searchSemanticModels3D({
        input,
        user: ctx.user,
        asModerator: actsAsModerator(ctx),
        track: ctx.track,
      });
      const latencyMs = Date.now() - started;

      if (!input.cursor) {
        const { query, cursor, limit, ...filters } = input;
        void ctx.track
          .search({
            query,
            index: 'models3d_semantic',
            filters: { ...filters, resultCount: result.items.length, latencyMs },
          })
          .catch(() => undefined);
      }

      return { ...result, latencyMs };
    }),
});
