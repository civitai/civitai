import { usageLimits } from '~/shared/constants/usage-limits';
import { timeSemanticSearch } from '~/server/metrics/semantic-search.metrics';
import { rateLimit } from '~/server/middleware.trpc';
import { refuseProfaneSearch } from '~/server/utils/refuse-profane-search';
import { semanticArticleSearchSchema } from '~/server/schema/semantic-article-search.schema';
import { searchSemanticArticles } from '~/server/services/semantic-article-search.service';
import { isFlagProtected, publicProcedure, router } from '~/server/trpc';
import { actsAsModerator } from '~/server/utils/image-media-visibility';

export const semanticArticleSearchRouter = router({
  search: publicProcedure
    .use(timeSemanticSearch('articles'))
    .use(isFlagProtected('semanticArticleSearch', 'articleFeedSearch'))
    // Signed-out visitors share an IP bucket, so theirs is lower.
    .use(rateLimit(usageLimits('search.semantic-signed-out', 'search.semantic')))
    .input(semanticArticleSearchSchema)
    .use(refuseProfaneSearch)
    .query(async ({ input, ctx }) => {
      const started = Date.now();
      const result = await searchSemanticArticles({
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
            index: 'articles_semantic',
            filters: { ...filters, resultCount: result.items.length, latencyMs },
          })
          .catch(() => undefined);
      }

      return { ...result, latencyMs };
    }),
});
