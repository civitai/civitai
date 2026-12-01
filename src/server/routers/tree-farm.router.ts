import * as z from 'zod';
import { getEventAccess } from '~/server/events/event-access';
import {
  getFreshTreesCollectionId,
  getLine,
  getLineHealth,
} from '~/server/events/tree-farm/line.service';
import { getMyTreeFarm } from '~/server/events/tree-farm/tree-farm.service';
import { treefarm2026 } from '~/server/events/treefarm2026.event';
import { protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { domainServableLevels, viewerBrowsingLevel } from '~/server/utils/browsing-level';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { toQueueImage } from '~/server/utils/queue-image';
import { canReadEvent } from '~/shared/constants/event-access.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';

async function assertReadable(user?: { id: number; isModerator?: boolean }) {
  const access = await getEventAccess(treefarm2026, user);
  if (!canReadEvent(access)) throw throwNotFoundError();
}

// Holiday Tree Farm (events/tree-farm). Hanging an ornament is the sticker placement mutation.
export const treeFarmRouter = router({
  // The three trees on the line, masked per viewer; moderators also get the line job's health.
  getLine: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ browsingLevel: z.number().int() }))
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx.user);
      const line = await getLine();
      const domainLevels = domainServableLevels(ctx);
      const viewerLevels = viewerBrowsingLevel(ctx, input.browsingLevel);
      return {
        ...line,
        trees: line.trees.map((tree) => ({
          ...tree,
          image: toQueueImage(tree.image, domainLevels, viewerLevels),
        })),
        health: ctx.user?.isModerator ? await getLineHealth() : undefined,
      };
    }),
  // Shipped trees live in the CivitaiOfficial Fresh Trees image collection; the page reads it through
  // the image feed by this id. Null before the first tree ships.
  getShipped: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx.user);
      return { collectionId: await getFreshTreesCollectionId() };
    }),
  // The viewer's ornaments of this event and which already hung today.
  getMine: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx.user);
      return getMyTreeFarm(ctx.user.id);
    }),
});
