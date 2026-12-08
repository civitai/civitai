import * as z from 'zod';
import {
  getFreshTreesCollectionId,
  getShippedTreeNumbers,
  getLine,
  getLineHealth,
} from '~/server/events/tree-farm/line.service';
import { setTreeFarmRosterOptIn } from '~/server/events/tree-farm/boards.service';
import { getMyTreeFarm } from '~/server/events/tree-farm/tree-farm.service';
import { CacheTTL } from '~/server/common/constants';
import { edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import { middleware, protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { domainServableLevels, viewerBrowsingLevel } from '~/server/utils/browsing-level';
import {
  assertLiveReadable,
  assertTreeFarmReadable,
  treeFarmBoardProcedures,
} from '~/server/routers/tree-farm-board.procedures';
import { toQueueImage } from '~/server/utils/queue-image';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { TREE_FARM_SHIPPED_NUMBERS_MAX } from '~/shared/constants/treefarm2026.constants';
import { usageLimits } from '~/shared/constants/usage-limits';

/**
 * A push re-reads these; signed in, the re-read must reach the origin. Spelled `skip: ...ctx.user`,
 * not skipEdgeCache(ctx): edge-cache-identity.guard.test.ts only recognises this form as an authed
 * opt-out.
 */
const skipEdgeCacheSignedIn = middleware(async ({ ctx, next }) => {
  // In place: the response headers are read from this same cache object.
  if (ctx.cache && ctx.user) Object.assign(ctx.cache, { skip: !!ctx.user });
  return next();
});

// Holiday Tree Farm (events/tree-farm). Hanging an ornament is the sticker placement mutation.
export const treeFarmRouter = router({
  ...treeFarmBoardProcedures,
  // protectedProcedure, not guardedProcedure: anyone must be able to take themself off. Who may be
  // listed is the board's own player filter.
  setRosterOptIn: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ optIn: z.boolean() }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      return setTreeFarmRosterOptIn(ctx.user.id, input.optIn);
    }),
  // The trees on the line, masked per viewer; moderators also get the line job's health.
  getLine: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ browsingLevel: z.number().int() }))
    .use(skipEdgeCacheSignedIn)
    // Short: a signed-out viewer only polls it, and each ship changes it.
    .use(edgeCacheIt({ ttl: 10 }))
    .query(async ({ ctx, input }) => {
      const { isModerator } = await assertLiveReadable(ctx);
      const line = await getLine();
      const domainLevels = domainServableLevels(ctx);
      const viewerLevels = viewerBrowsingLevel(ctx, input.browsingLevel);
      return {
        ...line,
        trees: line.trees.map((tree) => ({
          ...tree,
          image: toQueueImage(tree.image, domainLevels, viewerLevels),
        })),
        health: isModerator ? await getLineHealth() : undefined,
      };
    }),
  getShipped: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(skipEdgeCacheSignedIn)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx }) => {
      await assertLiveReadable(ctx);
      return { collectionId: await getFreshTreesCollectionId() };
    }),
  // Tree N under each shipped tree the list has loaded.
  getShippedNumbers: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ imageIds: z.number().int().array().max(TREE_FARM_SHIPPED_NUMBERS_MAX) }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      return getShippedTreeNumbers(input.imageIds);
    }),
  // The viewer's ornaments of this event and which already hung today.
  getMine: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyTreeFarm(ctx.user.id);
    }),
});
