import { usageLimits } from '~/shared/constants/usage-limits';
import { CacheTTL } from '~/server/common/constants';
import { cacheIt, edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import type { EventInput } from '~/server/schema/event.schema';
import {
  donateToEventSchema,
  eventCosmeticScoresSchema,
  eventSchema,
  placeableContentPageSchema,
  rosterOptInSchema,
  showcaseHatSchema,
  teamRosterSchema,
  teamScoreHistorySchema,
  watchEventPointsSchema,
  wornEventHatSchema,
} from '~/server/schema/event.schema';
import { markEventPointsWatched } from '~/server/events/points/watch.service';
import { eventUserOf, eventViewerOf } from '~/server/events/event-viewer';
import { isSessionOrFullUserKey } from '~/server/services/oauth/enforce-token-scope';
import {
  activateEventCosmetic,
  donate,
  getViewerEventAccess,
  getEventCosmetic,
  getEventData,
  getEventRewards,
  getTeamScoreHistory,
  getTeamScores,
  getEventContributors,
  getUserRank,
  getEventPartners,
  getEventStandings,
  getMyEventCosmeticScores,
  getEventCosmeticScores,
  getEventHatCatalog,
  getMyEventHats,
  getMyEventHatPlacementStats,
  getPlaceableEventContent,
  getPlaceableEventContentPage,
  getWornEventHat,
  getTeamRoster,
  getMyRosterStatus,
  setRosterOptIn,
  getMyShowcaseHat,
  getMyShowcaseHatArt,
  setShowcaseHat,
} from '~/server/services/event.service';
import { getNavBanners } from '~/server/services/nav-banner.service';
import { unequipEventHats } from '~/server/services/cosmetic.service';
import {
  middleware,
  protectedProcedure,
  publicProcedure,
  router,
  refuseImpersonatedMoney,
} from '~/server/trpc';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { TokenScope } from '~/shared/constants/token-scope.constants';

// Reads an event the viewer cannot see as an unknown one, ahead of any cache: a cached response
// must never answer for the gate. A viewer who sees the event differently from a signed-out viewer
// (a tester in the preview, or a moderator while the flag's base is off) gets a response that is
// never cached, at the edge or in Redis, where someone else could be served it.
const eventGate = middleware(async ({ ctx, input, next }) => {
  const { event } = input as EventInput;
  const access = await getViewerEventAccess({ event, viewer: eventViewerOf(ctx) });
  if (access === 'closed') throw throwNotFoundError("That event doesn't exist");
  if (!ctx.cache || !ctx.user) return next();
  if ((await getViewerEventAccess({ event, viewer: undefined })) === access) return next();
  return next({ ctx: { cache: { ...ctx.cache, skip: true, canCache: false } } });
});

// A response that fell back from the live totals is not cached at the edge. edgeCacheIt re-reads
// `skip` after the resolver runs (see home-block.controller for the same in-resolver opt-out).
export const skipEdgeCache = (ctx: { cache?: { skip?: boolean } | null }) => {
  if (ctx.cache) ctx.cache.skip = true;
};

export const eventRouter = router({
  // What the viewer may do with an event: closed, preview, open or ended. Per viewer, so uncached.
  getAccess: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getViewerEventAccess({ ...input, viewer: eventViewerOf(ctx) })),
  // The nav strips for events this viewer can play. Seeded by the settings bootstrap; see
  // nav-banner.service.ts for why it never reads cookies.
  getNavBanners: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(({ ctx }) => getNavBanners({ viewer: eventViewerOf(ctx) })),
  getData: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    // .use(edgeCacheIt({ ttl: CacheTTL.lg }))
    .query(({ ctx, input }) => getEventData({ ...input, viewer: eventViewerOf(ctx) })),
  getTeamScores: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(({ ctx, input }) =>
      getTeamScores({ ...input, viewer: eventViewerOf(ctx), onDegraded: () => skipEdgeCache(ctx) })
    ),
  getTeamScoreHistory: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(teamScoreHistorySchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(({ ctx, input }) =>
      getTeamScoreHistory({
        ...input,
        viewer: eventViewerOf(ctx),
        onDegraded: () => skipEdgeCache(ctx),
      })
    ),
  getCosmetic: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getEventCosmetic({ user: eventUserOf(ctx), ...input })),
  getPartners: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.day }))
    .query(({ ctx, input }) => getEventPartners({ ...input, viewer: eventViewerOf(ctx) })),
  getRewards: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.lg }))
    .query(({ ctx, input }) => getEventRewards({ ...input, viewer: eventViewerOf(ctx) })),
  activateCosmetic: protectedProcedure
    .meta({ requiredScope: TokenScope.SocialWrite })
    .input(eventSchema)
    .mutation(({ ctx, input }) => activateEventCosmetic({ user: eventUserOf(ctx), ...input })),
  donate: protectedProcedure
    .use(refuseImpersonatedMoney)
    .meta({ requiredScope: TokenScope.SocialTip, blockApiKeys: true })
    .input(donateToEventSchema)
    .mutation(({ input, ctx }) => donate({ userId: ctx.user.id, ...input })),
  getDonors: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(
      cacheIt({
        ttl: CacheTTL.day,
        tags: (input: EventInput) => ['event-donors', `event-donors-${input.event}`],
      })
    )
    .use(
      edgeCacheIt({
        ttl: CacheTTL.xs,
        tags: () => ['event-donors'],
      })
    )
    .query(({ ctx, input }) => getEventContributors({ ...input, viewer: eventViewerOf(ctx) })),
  getStandings: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(({ ctx, input }) =>
      getEventStandings({
        ...input,
        viewer: eventViewerOf(ctx),
        onDegraded: () => skipEdgeCache(ctx),
      })
    ),
  getHatCatalog: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.lg }))
    .query(({ ctx, input }) => getEventHatCatalog({ ...input, viewer: eventViewerOf(ctx) })),
  getMyCosmeticScores: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getMyEventCosmeticScores({ user: eventUserOf(ctx), ...input })),
  getCosmeticScores: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventCosmeticScoresSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(({ ctx, input }) =>
      getEventCosmeticScores({
        ...input,
        viewer: eventViewerOf(ctx),
        onDegraded: () => skipEdgeCache(ctx),
      })
    ),
  // The hat on one card, read when its popover opens. The same for every viewer who sees the event.
  // Short-lived at the edge: its points are a live total, and an open popover only moves on pushes.
  getWornHat: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(wornEventHatSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(({ ctx, input }) =>
      getWornEventHat({
        ...input,
        viewer: eventViewerOf(ctx),
        onDegraded: () => skipEdgeCache(ctx),
      })
    ),
  // The caller's own hats and content: per user, so never cached.
  getMyHats: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) =>
      getMyEventHats({ user: eventUserOf(ctx), asOwner: isSessionOrFullUserKey(ctx), ...input })
    ),
  removeMyHats: protectedProcedure
    .meta({ requiredScope: TokenScope.CollectionsWrite })
    .input(eventSchema)
    .use(rateLimit(usageLimits('events.hat-removals')))
    .mutation(({ ctx, input }) => unequipEventHats({ userId: ctx.user.id, event: input.event })),
  getMyHatPlacementStats: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getMyEventHatPlacementStats({ user: eventUserOf(ctx), ...input })),
  getPlaceableContent: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) =>
      getPlaceableEventContent({
        user: eventUserOf(ctx),
        asOwner: isSessionOrFullUserKey(ctx),
        ...input,
      })
    ),
  getPlaceableContentPage: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(placeableContentPageSchema)
    .query(({ ctx, input }) =>
      getPlaceableEventContentPage({
        user: eventUserOf(ctx),
        asOwner: isSessionOrFullUserKey(ctx),
        ...input,
      })
    ),
  // Marks live point topics as on screen, so the pusher sends them (events/points/watch.ts). Called on
  // view and every 30s while in view; no Postgres on this path. A page refreshing its sections makes
  // about 6 a minute, plus one per section scrolled into view and one per 50 hats; anonymous viewers
  // share a bucket per IP. 60 a minute leaves room for that without letting one caller churn the set.
  watchPoints: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(watchEventPointsSchema)
    .use(rateLimit(usageLimits('events.points-reads')))
    .mutation(({ ctx, input }) => markEventPointsWatched(input, eventViewerOf(ctx))),
  // One page of a team's roster: only members who opted in. The same for every viewer who sees the
  // event, so short-lived at the edge; cards then move on pushes.
  getTeamRoster: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(teamRosterSchema)
    .use(eventGate)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(({ ctx, input }) => getTeamRoster({ ...input, viewer: eventViewerOf(ctx) })),
  getMyRosterStatus: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getMyRosterStatus({ user: eventUserOf(ctx), ...input })),
  setRosterOptIn: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(rosterOptInSchema)
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(({ ctx, input }) => setRosterOptIn({ user: eventUserOf(ctx), ...input })),
  getMyShowcaseHat: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getMyShowcaseHat({ user: eventUserOf(ctx), ...input })),
  getMyShowcaseHatArt: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getMyShowcaseHatArt({ user: eventUserOf(ctx), ...input })),
  setShowcaseHat: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(showcaseHatSchema)
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(({ ctx, input }) => setShowcaseHat({ user: eventUserOf(ctx), ...input })),
  getUserRank: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(eventSchema)
    .query(({ ctx, input }) => getUserRank({ user: eventUserOf(ctx), ...input })),
});
