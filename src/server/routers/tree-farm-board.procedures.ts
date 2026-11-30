import * as z from 'zod';
import { CacheTTL } from '~/server/common/constants';
import { getEventAccess } from '~/server/events/event-access';
import {
  getMyTreeFarmMilestones,
  getMyTreeFarmRanks,
  getTreeFarmGoal,
  getTreeFarmLeaderboard,
} from '~/server/events/tree-farm/boards.service';
import {
  claimTreeFarmStarter,
  getTreeFarmStarters,
} from '~/server/events/tree-farm/starter.service';
import { treefarm2026 } from '~/server/events/treefarm2026.event';
import { edgeCacheIt } from '~/server/middleware.trpc';
import { skipEdgeCache } from '~/server/routers/event.router';
import { guardedProcedure, protectedProcedure, publicProcedure } from '~/server/trpc';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { canPlayEvent, canReadEvent } from '~/shared/constants/event-access.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';

type Ctx = { user?: { id: number; isModerator?: boolean }; cache?: { skip?: boolean } | null };

/** 404 when the viewer cannot read the event; a viewer who sees more than a signed-out one is not edge-cached. */
async function assertReadable(ctx: Ctx) {
  const access = await getEventAccess(treefarm2026, ctx.user);
  if (!canReadEvent(access)) throw throwNotFoundError();
  if (ctx.user && access !== (await getEventAccess(treefarm2026, undefined))) skipEdgeCache(ctx);
}

async function assertPlayable(user: { id: number; isModerator?: boolean }) {
  if (!canPlayEvent(await getEventAccess(treefarm2026, user))) throw throwNotFoundError();
}

const leaderboardInput = z.object({
  board: z.enum(['ornaments', 'trees']),
  limit: z.number().int().min(1).max(100).default(10),
});

// Leaderboards, community goal, milestone claims and the starter picker, spread into the `treeFarm`
// router. Public reads are the same for every viewer (edge-cached); per-viewer reads are separate.
// Milestone cosmetics are claimed through the existing `user.claimCosmetic`.
export const treeFarmBoardProcedures = {
  getLeaderboard: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(leaderboardInput)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx);
      return getTreeFarmLeaderboard({ ...input, onDegraded: () => skipEdgeCache(ctx) });
    }),
  getMyRanks: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getMyTreeFarmRanks(ctx.user.id);
    }),
  getGoal: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getTreeFarmGoal({ onDegraded: () => skipEdgeCache(ctx) });
    }),
  getMyMilestones: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getMyTreeFarmMilestones(ctx.user.id);
    }),
  getStarters: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(edgeCacheIt({ ttl: CacheTTL.lg }))
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getTreeFarmStarters();
    }),
  // Guarded like the sticker create mutation that hangs ornaments: muted or unverified accounts cannot.
  claimStarter: guardedProcedure
    .input(z.object({ cosmeticId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertPlayable(ctx.user);
      return claimTreeFarmStarter({ userId: ctx.user.id, cosmeticId: input.cosmeticId });
    }),
};
