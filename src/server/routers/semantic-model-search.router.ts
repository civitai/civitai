import { actsAsModerator } from '~/server/utils/image-media-visibility';
import { usageLimits } from '~/shared/constants/usage-limits';
import { modelFeedQueryOptions } from '~/server/controllers/model.controller';
import { timeSemanticSearch } from '~/server/metrics/semantic-search.metrics';
import { rateLimit } from '~/server/middleware.trpc';
import { refuseProfaneSearch } from '~/server/utils/refuse-profane-search';
import { semanticModelSearchSchema } from '~/server/schema/semantic-model-search.schema';
import { searchSemanticModels } from '~/server/services/semantic-model-search.service';
import { isFlagProtected, publicProcedure, router } from '~/server/trpc';

export const semanticModelSearchRouter = router({
  search: publicProcedure
    .use(timeSemanticSearch('models'))
    .use(isFlagProtected('modelFeedSearch'))
    // Signed-out visitors share an IP bucket, so theirs is lower.
    .use(rateLimit(usageLimits('search.semantic-signed-out', 'search.semantic')))
    .input(semanticModelSearchSchema)
    .use(refuseProfaneSearch)
    .query(async ({ input, ctx }) => {
      const started = Date.now();
      const result = await searchSemanticModels({
        input,
        user: ctx.user,
        asModerator: actsAsModerator(ctx),
        queryOptions: await modelFeedQueryOptions(ctx),
        track: ctx.track,
        // As model.getAll: rows that depend on who asked are never cached for another viewer.
        onViewerDependent: () => (ctx.cache.canCache = false),
      });
      const latencyMs = Date.now() - started;

      if (!input.cursor) {
        const { query, cursor, limit, ...filters } = input;
        void ctx.track
          .search({
            query,
            index: 'models_semantic',
            filters: { ...filters, resultCount: result.items.length, latencyMs },
          })
          .catch(() => undefined);
      }

      return { ...result, latencyMs };
    }),
});
