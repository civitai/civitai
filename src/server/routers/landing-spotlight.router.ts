import * as z from 'zod';
import { CacheTTL } from '~/server/common/constants';
import { edgeCacheIt, edgeCacheSignedOutOnly, rateLimit } from '~/server/middleware.trpc';
import { spotlightSurfaceSchema } from '~/server/schema/landing-spotlight-card.schema';
import { getSpotlightCards } from '~/server/services/landing-spotlight-card.service';
import { publicProcedure, router } from '~/server/trpc';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { usageLimits } from '~/shared/constants/usage-limits';

export const landingSpotlightRouter = router({
  /** The hero's cards for a landing page. */
  getCards: publicProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .input(z.object({ surface: spotlightSurfaceSchema }))
    .use(rateLimit(usageLimits('landing.spotlight-cards')))
    .use(edgeCacheSignedOutOnly)
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(({ input, ctx }) => getSpotlightCards({ ...input, music: ctx.features.music })),
});
