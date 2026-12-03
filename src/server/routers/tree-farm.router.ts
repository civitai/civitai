import * as z from 'zod';
import {
  getFreshTreesCollectionId,
  getLine,
  getLineHealth,
} from '~/server/events/tree-farm/line.service';
import { eventViewerOf } from '~/server/events/event-viewer';
import { getMyTreeFarm } from '~/server/events/tree-farm/tree-farm.service';
import { protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { domainServableLevels, viewerBrowsingLevel } from '~/server/utils/browsing-level';
import {
  assertTreeFarmReadable,
  treeFarmBoardProcedures,
} from '~/server/routers/tree-farm-board.procedures';
import { toQueueImage } from '~/server/utils/queue-image';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Holiday Tree Farm (events/tree-farm). Hanging an ornament is the sticker placement mutation.
export const treeFarmRouter = router({
  ...treeFarmBoardProcedures,
  // The three trees on the line, masked per viewer; moderators also get the line job's health.
  getLine: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ browsingLevel: z.number().int() }))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      const line = await getLine();
      const domainLevels = domainServableLevels(ctx);
      const viewerLevels = viewerBrowsingLevel(ctx, input.browsingLevel);
      return {
        ...line,
        trees: line.trees.map((tree) => ({
          ...tree,
          image: toQueueImage(tree.image, domainLevels, viewerLevels),
        })),
        health: eventViewerOf(ctx).isModerator ? await getLineHealth() : undefined,
      };
    }),
  getShipped: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return { collectionId: await getFreshTreesCollectionId() };
    }),
  // The viewer's ornaments of this event and which already hung today.
  getMine: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyTreeFarm(ctx.user.id);
    }),
});
