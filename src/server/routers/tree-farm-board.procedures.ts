import * as z from 'zod';
import { CacheTTL } from '~/server/common/constants';
import { getEventAccess } from '~/server/events/event-access';
import { eventViewerOf } from '~/server/events/event-viewer';
import {
  getMyTreeFarmMilestones,
  getMyTreeFarmRanks,
  getMyTreeFarmRosterOptIn,
  getTreeFarmGoal,
  getTreeFarmLeaderboard,
  getTreeFarmRoster,
  ROSTER_CURSOR_MAX,
  setTreeFarmMilestoneTarget,
  setTreeFarmRosterOptIn,
  TREE_FARM_RUNG_IDS,
} from '~/server/events/tree-farm/boards.service';
import {
  claimTreeFarmStarter,
  getTreeFarmStarters,
} from '~/server/events/tree-farm/starter.service';
import { resetTreeFarmPreview } from '~/server/events/tree-farm/preview-reset.service';
import { treefarm2026 } from '~/server/events/treefarm2026.event';
import { edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import { skipEdgeCache } from '~/server/routers/event.router';
import {
  guardedProcedure,
  moderatorProcedure,
  protectedProcedure,
  publicProcedure,
} from '~/server/trpc';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { canPlayEvent, canReadEvent } from '~/shared/constants/event-access.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { usageLimits } from '~/shared/constants/usage-limits';

type Ctx = Parameters<typeof eventViewerOf>[0] & { cache?: { skip?: boolean } | null };

/** 404 when the viewer cannot read the event. Every Tree Farm read goes through this one gate. */
export async function assertTreeFarmReadable(ctx: Ctx) {
  const access = await getEventAccess(treefarm2026, eventViewerOf(ctx));
  if (!canReadEvent(access)) throw throwNotFoundError();
  return access;
}

/** A viewer who sees more than a signed-out one is not edge-cached. */
async function assertReadable(ctx: Ctx) {
  const access = await assertTreeFarmReadable(ctx);
  if (ctx.user && access !== (await getEventAccess(treefarm2026, undefined))) skipEdgeCache(ctx);
}

async function assertPlayable(ctx: Ctx) {
  if (!canPlayEvent(await getEventAccess(treefarm2026, eventViewerOf(ctx))))
    throw throwNotFoundError();
}

const leaderboardInput = z.object({
  board: z.enum(['ornaments', 'trees']),
  limit: z.number().int().min(1).max(100).default(10),
});

export const treeFarmBoardProcedures = {
  getLeaderboard: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(leaderboardInput)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx);
      return getTreeFarmLeaderboard({ ...input, onDegraded: () => skipEdgeCache(ctx) });
    }),
  // Same for every viewer, so it is edge-cached.
  getRoster: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(
      z.object({
        sort: z.enum(['owned', 'ornaments', 'trees']),
        cursor: z.number().int().min(0).max(ROSTER_CURSOR_MAX).default(0),
        limit: z.number().int().min(1).max(48).default(24),
      })
    )
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx);
      return getTreeFarmRoster({ ...input, onDegraded: () => skipEdgeCache(ctx) });
    }),
  getMyRosterOptIn: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getMyTreeFarmRosterOptIn(ctx.user.id);
    }),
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
  // guardedProcedure, not protectedProcedure: muted, banned and unverified accounts must not claim.
  claimStarter: guardedProcedure
    .input(z.object({ cosmeticId: z.number().int().positive() }))
    .mutation(async ({ ctx, input }) => {
      await assertPlayable(ctx);
      return claimTreeFarmStarter({ userId: ctx.user.id, cosmeticId: input.cosmeticId });
    }),
  setMilestoneTarget: moderatorProcedure
    .input(
      z.object({
        rung: z.enum(TREE_FARM_RUNG_IDS),
        at: z.number().int().positive(),
        allowImmediateOpen: z.boolean().optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      setTreeFarmMilestoneTarget({ ...input, moderatorId: ctx.user.id })
    ),
  resetPreview: moderatorProcedure
    .input(z.object({ dryRun: z.boolean().default(true) }))
    .mutation(({ ctx, input }) =>
      resetTreeFarmPreview({ moderatorId: ctx.user.id, dryRun: input.dryRun })
    ),
};
