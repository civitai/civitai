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
  TREE_FARM_RUNG_IDS,
} from '~/server/events/tree-farm/boards.service';
import {
  claimTreeFarmStarter,
  getTreeFarmStarters,
} from '~/server/events/tree-farm/starter.service';
import { runTreeFarmPostEvent } from '~/server/events/tree-farm/post-event.service';
import { resetTreeFarmPreview } from '~/server/events/tree-farm/preview-reset.service';
import { refreshMyReadyCount } from '~/server/events/tree-farm/tree-farm.service';
import { getTreesPerHour } from '~/server/events/tree-farm/trees-per-hour';
import {
  autoHangKnobsSchema,
  paceKnobsSchema,
  PRIVATE_PLANTS_PER_DAY_MAX,
  setTreeFarmTuning,
} from '~/server/events/tree-farm/tuning';
import {
  TREE_LINE_SLOTS_MAX,
  TREE_LOAD_IN_SECONDS_MAX,
} from '~/shared/constants/treefarm2026.constants';
import { treefarm2026 } from '~/server/events/treefarm2026.event';
import { edgeCacheIt } from '~/server/middleware.trpc';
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

type Ctx = Parameters<typeof eventViewerOf>[0] & { cache?: { skip?: boolean } | null };

/** 404 when the viewer cannot read the event. Every Tree Farm read goes through this one gate. */
export async function assertTreeFarmReadable(ctx: Ctx) {
  const access = await getEventAccess(treefarm2026, eventViewerOf(ctx));
  if (!canReadEvent(access)) throw throwNotFoundError();
  return access;
}

/** A viewer who sees more than a signed-out one is not edge-cached. */
export async function assertReadable(ctx: Ctx) {
  const access = await assertTreeFarmReadable(ctx);
  if (ctx.user && access !== (await getEventAccess(treefarm2026, undefined))) skipEdgeCache(ctx);
}

/**
 * The gate for the reads a line push re-reads (getLine, getShipped, a live getGoal). Edge-cached only
 * signed out: a signed-in re-read must reach the origin or it gets the pre-push edge copy.
 */
export async function assertLiveReadable(ctx: Ctx) {
  await assertTreeFarmReadable(ctx);
  if (ctx.user) skipEdgeCache(ctx);
  return { isModerator: eventViewerOf(ctx).isModerator };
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
    // Not edge-cached: the rows depend on whether the viewer opted in.
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx);
      return getTreeFarmLeaderboard({ ...input, viewerId: ctx.user?.id });
    }),
  getRoster: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(
      z.object({
        sort: z.enum(['owned', 'ornaments', 'trees']),
        cursor: z.number().int().min(0).max(ROSTER_CURSOR_MAX).default(0),
        limit: z.number().int().min(1).max(48).default(24),
      })
    )
    // Not edge-cached: the rows depend on whether the viewer opted in.
    .query(async ({ ctx, input }) => {
      await assertReadable(ctx);
      return getTreeFarmRoster({ ...input, viewerId: ctx.user?.id });
    }),
  getMyRosterOptIn: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getMyTreeFarmRosterOptIn(ctx.user.id);
    }),
  getMyRanks: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getMyTreeFarmRanks(ctx.user.id);
    }),
  getGoal: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    // `live` only from a subscribed page; the home bar's polls keep sharing the edge copy.
    .input(z.object({ live: z.boolean().optional() }).optional())
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx, input }) => {
      await (input?.live ? assertLiveReadable(ctx) : assertReadable(ctx));
      return getTreeFarmGoal({ onDegraded: () => skipEdgeCache(ctx) });
    }),
  // Separate from getGoal, the hot path.
  getTreesPerHour: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx }) => {
      await assertReadable(ctx);
      return getTreesPerHour();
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
      const claimed = await claimTreeFarmStarter({
        userId: ctx.user.id,
        cosmeticId: input.cosmeticId,
      });
      // The event strip's count, or a new player's first ornament stays hidden for the cache TTL.
      await refreshMyReadyCount(ctx.user.id);
      return claimed;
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
  /** Tuning without a deploy; omitted fields keep their stored value. */
  setTuning: moderatorProcedure
    .input(
      z.object({
        lineSlots: z.number().int().min(1).max(TREE_LINE_SLOTS_MAX).optional(),
        loadInSeconds: z.number().int().min(1).max(TREE_LOAD_IN_SECONDS_MAX).optional(),
        privatePlantsPerDay: z.number().int().min(1).max(PRIVATE_PLANTS_PER_DAY_MAX).optional(),
        pace: paceKnobsSchema.partial().optional(),
        autoHang: autoHangKnobsSchema.partial().optional(),
      })
    )
    .mutation(({ ctx, input }) => setTreeFarmTuning({ ...input, moderatorId: ctx.user.id })),
  resetPreview: moderatorProcedure
    .input(z.object({ dryRun: z.boolean().default(true) }))
    .mutation(({ ctx, input }) =>
      resetTreeFarmPreview({ moderatorId: ctx.user.id, dryRun: input.dryRun })
    ),
  /** The end-of-event job's fallback trigger. A real run still needs ENDS_AT and its switch on. */
  runPostEvent: moderatorProcedure
    .input(z.object({ dryRun: z.boolean().default(true) }))
    .mutation(({ input }) => runTreeFarmPostEvent({ dryRun: input.dryRun })),
};
