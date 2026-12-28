import { getHatPlacementViews } from '~/server/events/points/placement-stats';
import { getTurfEvent } from '~/server/events/turf/turf.service';
import { Prisma } from '@prisma/client';
import { getTRPCErrorFromUnknown } from '@trpc/server';
import { pack } from 'msgpackr';
import { CacheTTL } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { getEntityCoverImage } from '~/server/services/image.service';
import type { EventDecorationData } from '~/shared/constants/event-decoration.constants';
import { getEventDecorationDefinition } from '~/shared/constants/event-decoration.constants';
import { ArticleStatus, CosmeticEntity, ModelStatus } from '~/shared/utils/prisma/enums';
import { eventEngine } from '~/server/events';
import type { EventViewer } from '~/server/events/event-access';
import {
  cosmeticCache,
  eventDecorationEntityCaches,
  profilePictureCache,
  publicContentCaches,
  refreshOwnedStickerCache,
  userBasicCache,
} from '~/server/redis/caches';
import { redis, REDIS_KEYS, REDIS_SUB_KEYS, sysRedis } from '~/server/redis/client';
import { hSetWithTTL } from '~/server/redis/atomic';
import type {
  EventInput,
  PlaceableContentPageInput,
  RosterOptInInput,
  ShowcaseHatInput,
  TeamRosterInput,
  TeamScoreHistoryInput,
  WornEventHatInput,
} from '~/server/schema/event.schema';
import type {
  CosmeticScore,
  CosmeticScoreKey,
} from '~/server/events/scoring/cosmetic-placement.service';
import {
  cosmeticScoreKey,
  getCosmeticScores,
  getEventStandings as getScoredEventStandings,
  getUserCosmeticScores,
} from '~/server/events/scoring/cosmetic-placement.service';
import {
  decodeHat,
  entityKey,
  eventPointKeys,
  eventPointSeason,
  hatField,
  seasonHatTopicId,
  seasonOwnerTopicId,
  seasonTeamsTopicId,
  type EventPointSeason,
} from '~/server/events/points/keys';
import { eventRosterKeys, readRosterPage, type RosterHat } from '~/server/events/points/roster';
import {
  defaultRosterSyncDeps,
  ROSTER_SETTING,
  rosterEvents,
  rosterTeam,
  syncEventRosterMember,
  syncRosterMembersWith,
} from '~/server/events/points/roster-sync';
import { isEventPointsEnabled } from '~/server/events/points/enabled';
import { getHatTotals, getTeamPoints } from '~/server/events/points/read';
import type { EventHat, EventPointEntityType } from '~/server/events/points/types';
import { logSysRedisFailOpen } from '~/server/redis/fail-open-log';
import { getCosmeticDetail } from '~/server/services/cosmetic.service';
import {
  cosmeticStatus,
  getCosmeticsForUsers,
  getUserSettings,
  patchUserSettings,
} from '~/server/services/user.service';
import { throwBadRequestError, throwNotFoundError } from '~/server/utils/errorHandling';
import {
  getShowcaseHatForUser,
  refreshShowcaseHats,
  resolveShowcaseHatIds,
  SHOWCASE_EVENT,
  SHOWCASE_OFF,
  SHOWCASE_SETTING,
} from '~/server/events/showcase-hat';
import { bustUserCreator } from '~/server/services/user-creator.service';
import { stickerOrnamentEverSql } from '~/server/events/tree-farm/ornament-row';
import {
  canPickShowcaseOrnament,
  SHOWCASE_ORNAMENT_EVENT,
} from '~/shared/constants/showcase-hat.constants';
import { isDefined } from '~/utils/type-guards';

// Every event read is gated on what the viewer may see (event-access.ts); a closed event reads as an
// unknown one.
type Viewer = { viewer: EventViewer };

type SeasonEvent = { name: string; startDate: Date; teams: readonly string[] };
// Called when a live read fell back to the snapshot, so an edge-cached route can skip caching it:
// one sysRedis blip must not be served to everyone for minutes.
type OnDegraded = { onDegraded?: () => void };

type LiveHatTotals = Awaited<ReturnType<typeof getHatTotals>>;

// Live hat points and counts from the points engine. Null when sysRedis is unreachable, so the
// caller falls back to the hourly snapshot rather than showing zero.
async function liveHatTotals(
  event: SeasonEvent,
  hats: Omit<EventHat, 'team'>[],
  onDegraded?: () => void
): Promise<LiveHatTotals | null> {
  if (!hats.length) return { points: {}, counts: null };
  try {
    return await getHatTotals({ name: event.name, startDate: event.startDate }, hats);
  } catch (error) {
    logSysRedisFailOpen('read-degraded', 'liveHatTotals', error, { event: event.name });
    onDegraded?.();
    return null;
  }
}

// Points and counts come live, or from the hourly snapshot when the live read failed (counts also
// until the referee has written a live count base). The topic id is the current season's: in the
// preview, a keyed one only a read the preview allows hands out (points/keys.ts).
function hatScore(
  event: SeasonEvent,
  season: EventPointSeason,
  hat: Omit<EventHat, 'team'>,
  score: CosmeticScore | undefined,
  live: LiveHatTotals | null
) {
  const field = hatField(hat);
  const counts = live?.counts ? live.counts[field] : score;
  return {
    topicId: seasonHatTopicId(event.name, hat, season),
    points: live ? live.points[field] ?? 0 : score?.points ?? 0,
    impressions: (counts?.impressions ?? 0) + (score?.anonImpressions ?? 0),
    reactions: counts?.reactions ?? 0,
    comments: counts?.comments ?? 0,
    stickers: counts?.stickers ?? 0,
    remixes: counts?.remixes ?? 0,
    modelLikes: counts?.modelLikes ?? 0,
  };
}

export function getViewerEventAccess({ event, viewer }: EventInput & Viewer) {
  return eventEngine.getAccess(event, viewer);
}

export async function getEventData({ event, viewer }: EventInput & Viewer) {
  try {
    return await eventEngine.getEventData(event, viewer);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getTeamScores({
  event,
  viewer,
  onDegraded,
}: EventInput & Viewer & OnDegraded) {
  try {
    const access = await eventEngine.assertReadable(event, viewer);
    return await eventEngine.getTeamScores(event, access, { onDegraded });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getTeamScoreHistory({
  viewer,
  onDegraded,
  ...input
}: TeamScoreHistoryInput & Viewer & OnDegraded) {
  try {
    const access = await eventEngine.assertReadable(input.event, viewer);
    return await eventEngine.getTeamScoreHistory(input, access, { onDegraded });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

type EventCosmetic = Awaited<ReturnType<typeof cosmeticStatus>> & {
  cosmetic: Awaited<ReturnType<typeof cosmeticCache.fetch>>[number] | null;
};
const noCosmetic = {
  available: false,
  obtained: false,
  equipped: false,
  data: {},
  cosmetic: null,
} as EventCosmetic;
export async function getEventCosmetic({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  const userId = user.id;
  try {
    await eventEngine.assertReadable(event, user);
    const key = `${REDIS_KEYS.EVENT.CACHE}:${event}:${REDIS_SUB_KEYS.EVENT.COSMETICS}` as const;
    // TODO optimize, let's cache this to avoid multiple queries
    let userStatus = await redis.packed.hGet<
      Awaited<ReturnType<typeof cosmeticStatus>> & { cosmeticId: number }
    >(key, userId.toString());
    if (!userStatus) {
      const { cosmeticId } = await eventEngine.getUserData({ event, userId });
      if (!cosmeticId) return noCosmetic;

      const status = await cosmeticStatus({ id: cosmeticId, userId });
      userStatus = { ...status, cosmeticId };
      // Atomic packed-write: single EVAL replaces racy Promise.all([hSet, hExpire]).
      await hSetWithTTL(redis, key, userId.toString(), pack(userStatus), CacheTTL.hour * 1000);
    }

    const { cosmeticId } = userStatus;
    const cosmetic = (await cosmeticCache.fetch(cosmeticId))[cosmeticId];
    if (!cosmetic) return noCosmetic;

    return { ...userStatus, cosmetic } as EventCosmetic;
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getEventPartners({ event, viewer }: EventInput & Viewer) {
  try {
    await eventEngine.assertReadable(event, viewer);
    return await eventEngine.getPartners(event);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function activateEventCosmetic({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  const userId = user.id;
  try {
    if (eventEngine.isJoinEvent(event)) {
      const { cosmeticId, team, joined } = await eventEngine.join(event, user);
      const cosmetic = await getCosmeticDetail({ id: cosmeticId });
      if (joined) {
        await redis.hDel(
          `${REDIS_KEYS.EVENT.CACHE}:${event}:${REDIS_SUB_KEYS.EVENT.COSMETICS}`,
          userId.toString()
        );
        await eventEngine.queueAddRole({ event, team, userId });
        // Lists them now if they opted in before joining.
        void syncEventRosterMember(userId, { event });
      }
      return { cosmetic };
    }

    // Get cosmetic
    const { cosmeticId, team } = await eventEngine.getUserData({ event, userId });
    if (!cosmeticId) throw new Error("You don't have a cosmetic for this event");
    const cosmetic = await getCosmeticDetail({ id: cosmeticId });
    if (!cosmetic) throw new Error("That cosmetic doesn't exist");

    // Update database
    const [{ data }] = (await dbWrite.$queryRaw<{ data: any }[]>`
      INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt")
      VALUES (${userId}, ${cosmeticId}, ${event}, NOW())
      ON CONFLICT ("userId", "cosmeticId", "claimKey") DO UPDATE SET "equippedAt" = NOW()
      RETURNING data;
    `) ?? [{ data: {} }];

    await refreshOwnedStickerCache([userId]);

    const cacheKey =
      `${REDIS_KEYS.EVENT.CACHE}:${event}:${REDIS_SUB_KEYS.EVENT.COSMETICS}` as const;

    // Update cache — atomic packed-write replaces racy Promise.all([hSet, hExpire]).
    await hSetWithTTL(
      redis,
      cacheKey,
      userId.toString(),
      pack({
        equipped: true,
        available: true,
        obtained: true,
        data,
        cosmeticId,
      }),
      CacheTTL.hour * 1000
    );

    // Queue adding to role
    await eventEngine.queueAddRole({ event, team, userId });

    return { cosmetic };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function donate({
  event,
  userId,
  amount,
}: EventInput & { userId: number; amount: number }) {
  try {
    const result = await eventEngine.donate(event, { userId, amount });
    return result;
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getEventRewards({ event, viewer }: EventInput & Viewer) {
  try {
    await eventEngine.assertReadable(event, viewer);
    return await eventEngine.getRewards(event);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

/** Users as event boards show them: basic profile, profile picture (with its review state) and cosmetics. */
export async function getEventUserMap(userIds: number[]) {
  const [users, profilePictures, userCosmetics] = await Promise.all([
    userBasicCache.fetch(userIds),
    profilePictureCache.fetch(userIds),
    getCosmeticsForUsers(userIds),
  ]);

  return new Map(
    Object.values(users).map((user) => [
      user.id,
      {
        ...user,
        profilePicture: profilePictures[user.id],
        cosmetics: userCosmetics[user.id] ?? [],
      },
    ])
  );
}

export async function getEventContributors({ event, viewer }: EventInput & Viewer) {
  try {
    await eventEngine.assertReadable(event, viewer);
    const contributors = await eventEngine.getTopContributors(event);
    const userIdSet = new Set<number>();
    for (const team of Object.values(contributors.teams)) {
      for (const user of team) userIdSet.add(user.userId);
    }
    for (const user of contributors.allTime) userIdSet.add(user.userId);
    for (const user of contributors.day) userIdSet.add(user.userId);

    const userMap = await getEventUserMap(Array.from(userIdSet));

    return {
      allTime: contributors.allTime.map((user) => ({
        ...user,
        user: userMap.get(user.userId),
      })),
      day: contributors.day.map((user) => ({
        ...user,
        user: userMap.get(user.userId),
      })),
      teams: Object.fromEntries(
        Object.entries(contributors.teams).map(([team, users]) => [
          team,
          users.map((user) => ({ ...user, user: userMap.get(user.userId) })),
        ])
      ),
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getUserRank({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  const userId = user.id;
  try {
    await eventEngine.assertReadable(event, user);
    const { team } = await eventEngine.getUserData({ event, userId });
    const { teams } = await eventEngine.getTopContributors(event);
    if (!teams[team]) return null;

    const teamRankingIndex = teams[team].findIndex((x) => x.userId === userId);
    return teamRankingIndex >= 0 ? teamRankingIndex + 1 : null;
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getEventStandings({
  event,
  viewer,
  onDegraded,
}: EventInput & Viewer & OnDegraded) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, viewer);
    const [settled, live, engineOn, turfEvent] = await Promise.all([
      getScoredEventStandings(scored, { onDegraded }),
      liveTeamPoints(scored, onDegraded),
      isEventPointsEnabled().catch(() => false),
      // The live override applied: the turf board waits for the mode to go live.
      getTurfEvent(scored.name).catch(() => undefined),
    ]);
    const standings = withLiveTeamPoints(settled, live);
    const userIds = [
      ...new Set([
        ...standings.topCosmetics.map((x) => x.userId),
        ...Object.values(standings.topUsers).flatMap((x) => x.map((u) => u.userId)),
        ...(standings.topTurfPlayers ?? []).map((x) => x.userId),
      ]),
    ];
    const [basicUsers, profilePictures, userCosmetics, cosmeticDetails, teamHats] =
      await Promise.all([
        userBasicCache.fetch(userIds),
        profilePictureCache.fetch(userIds),
        getCosmeticsForUsers(userIds),
        cosmeticCache.fetch([...new Set(standings.topCosmetics.map((x) => x.cosmeticId))]),
        // Decoration only: a failed lookup costs the hats, never the standings.
        eventEngine.getJoinHats(event).catch(() => [] as { team: string; url: string | null }[]),
      ]);
    // As getEventContributors: UserAvatar draws the avatar and its decoration from these two.
    const users = Object.fromEntries(
      Object.values(basicUsers).map((user) => [
        user.id,
        {
          ...user,
          profilePicture: profilePictures[user.id],
          cosmetics: userCosmetics[user.id] ?? [],
        },
      ])
    );
    // Name and art of each top cosmetic, so the page can show which hat earned it.
    const cosmetics = Object.fromEntries(
      Object.entries(cosmeticDetails).map(([id, c]) => {
        const url = (c.data as { url?: unknown } | null)?.url;
        return [id, { name: c.name, url: typeof url === 'string' ? url : null }];
      })
    );
    // Public and edge-cached: a bought hat's claim key is its purchase's transaction id, so each
    // hat goes out under its opaque topic id instead. In the preview the ids are keyed ones, and the
    // gate never caches a tester's response.
    const season = eventPointSeason(scored.startDate, new Date());
    const topCosmetics = standings.topCosmetics.map(({ claimKey, ...rest }) => ({
      ...rest,
      topicId: seasonHatTopicId(
        scored.name,
        { ownerId: rest.userId, cosmeticId: rest.cosmeticId, claimKey },
        season
      ),
    }));
    // What the page subscribes to and marks for the live team totals.
    const teamsTopicId = seasonTeamsTopicId(scored.name, season);
    // Whether the team totals came from the live engine and it is running, so the page does not call
    // them hourly. With the kill switch off they are still read live but no longer move.
    const liveTotals = live !== null && engineOn;
    const turfLive = turfEvent?.turf.mode === 'live';
    return {
      ...standings,
      topCosmetics,
      teamsTopicId,
      liveTotals,
      turfLive,
      users,
      cosmetics,
      teamHats,
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// Null once the event has ended: from then on the page names a winner, and it must be the one the
// prize payout reads from the settled snapshot (eventEngine.getTeamScores), never a live total.
async function liveTeamPoints(
  event: SeasonEvent & { endDate: Date },
  onDegraded?: () => void,
  now = new Date()
) {
  if (event.endDate <= now) return null;
  try {
    return await getTeamPoints({
      name: event.name,
      startDate: event.startDate,
      teams: event.teams,
    });
  } catch (error) {
    logSysRedisFailOpen('read-degraded', 'liveTeamPoints', error, { event: event.name });
    onDegraded?.();
    return null;
  }
}

// Team totals from the live engine, re-ranked. History and the top lists stay on the settled
// snapshot.
function withLiveTeamPoints<T extends { teams: { team: string; score: number; rank: number }[] }>(
  standings: T,
  live: Record<string, number> | null
): T {
  if (!live) return standings;
  const teams = standings.teams
    .map((t) => ({ ...t, score: live[t.team] ?? 0 }))
    .sort((a, b) => b.score - a.score)
    .map((t, i) => ({ ...t, rank: i + 1 }));
  return { ...standings, teams };
}

type CatalogRow = { design: string | null; team: string | null; name: string; url: string | null };

// Every design of this event's decorations in every team colour, for visitors deciding whether to
// join: the free join design and what is on sale now. Read access only: it shows art and names,
// never prices or the viewer's own team, and is edge-cached for anonymous visitors, so a design
// staged for a later drop must not appear until its shop item is available. "On sale" is the
// shop's own rule (getShopSectionsWithItems) plus availableFrom.
export async function getEventHatCatalog({ event, viewer }: EventInput & Viewer) {
  try {
    await eventEngine.assertReadable(event, viewer);
    const joinDesign = eventEngine.getJoinDesign(event) ?? null;
    // Two reads: as one correlated EXISTS the planner estimates one row and JITs the query.
    const onSale = await dbRead.$queryRaw<{ id: number }[]>`
      SELECT DISTINCT si."cosmeticId" AS id
      FROM "CosmeticShopItem" si
      WHERE si."cosmeticId" IS NOT NULL AND si.status = 'Published' AND si.listed
        AND si."archivedAt" IS NULL
        AND (si."availableFrom" IS NULL OR si."availableFrom" <= now())
        AND (si."availableTo" IS NULL OR si."availableTo" >= now())
        AND EXISTS (
          SELECT 1 FROM "CosmeticShopSectionItem" ssi
          JOIN "CosmeticShopSection" ss ON ss.id = ssi."shopSectionId"
          WHERE ssi."shopItemId" = si.id AND ss.published
        )
    `;
    // Official art only (createdById null), as the shop shows unflagged viewers.
    const rows = await dbRead.$queryRaw<CatalogRow[]>`
      SELECT c.data->>'design' AS design, c.data->>'team' AS team, c.name, c.data->>'url' AS url
      FROM "Cosmetic" c
      WHERE c.type = 'ContentDecoration' AND c.data->>'event' = ${event}
        AND c."createdById" IS NULL
        AND (c.data->>'design' = ${joinDesign} OR c.id = ANY(${onSale.map((r) => r.id)}::int[]))
      ORDER BY c.id
    `;
    const designs = new Map<
      string,
      { design: string; name: string; hats: { team: string; url: string }[] }
    >();
    for (const r of rows) {
      if (!r.design || !r.team || !r.url) continue;
      let entry = designs.get(r.design);
      if (!entry) {
        entry = { design: r.design, name: hatDesignName(r.name, r.team), hats: [] };
        designs.set(r.design, entry);
      }
      entry.hats.push({ team: r.team, url: r.url });
    }
    return [...designs.values()];
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// "Party Cap - Blue" is "Party Cap" in Blue.
const hatDesignName = (name: string, team: string) => {
  const suffix = ` - ${team}`;
  return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
};

export async function getMyEventCosmeticScores({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, user);
    const scores = await getUserCosmeticScores(scored, user.id);
    const details = await cosmeticCache.fetch([...new Set(scores.map((x) => x.cosmeticId))]);
    const cosmetics = scores.map((x) => ({ ...x, name: details[x.cosmeticId]?.name ?? null }));
    const points = cosmetics.reduce((sum, x) => sum + x.points, 0);
    return { points, cosmetics };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

type MyHatRow = {
  cosmeticId: number;
  claimKey: string;
  name: string;
  data: EventDecorationData;
  equippedToType: CosmeticEntity | null;
  equippedToId: number | null;
  placedAt: string | null;
};

// Every decoration of this event the caller owns, where it is worn, when it may move again, and what
// it has earned. Read from the primary: it is the caller's own state, read right after they buy or
// move a hat, and a lagging replica would show the hat where it was.
export async function getMyEventHats({
  event,
  user,
  asOwner = false,
}: EventInput & { user: { id: number; isModerator?: boolean } } & CoverViews) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, user);
    const definition = getEventDecorationDefinition(event);
    const rows = await dbWrite.$queryRaw<MyHatRow[]>`
      SELECT uc."cosmeticId", uc."claimKey", c.name, c.data,
        uc."equippedToType", uc."equippedToId", uc.data->>'placedAt' AS "placedAt"
      FROM "UserCosmetic" uc
      JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
      WHERE uc."userId" = ${user.id}
        AND c.type = 'ContentDecoration'
        AND c.data->>'event' = ${event}
      ORDER BY uc."obtainedAt", uc."cosmeticId", uc."claimKey"
    `;
    const keys = rows.map((r) => ({
      userId: user.id,
      cosmeticId: r.cosmeticId,
      claimKey: r.claimKey,
    }));
    const placed = rows
      .filter((r) => r.equippedToType && r.equippedToId)
      .map((r) => ({ entityType: r.equippedToType!, entityId: r.equippedToId! }));
    const hats = rows.map((r) => ({
      ownerId: user.id,
      cosmeticId: r.cosmeticId,
      claimKey: r.claimKey,
    }));
    const [scores, entities, live] = await Promise.all([
      getCosmeticScores(scored, keys),
      getPlaceableEntities(placed, asOwner ? user : undefined),
      liveHatTotals(scored, hats),
    ]);

    const now = Date.now();
    const season = eventPointSeason(scored.startDate, new Date(now));
    return rows.map((r) => {
      const placedAt = r.placedAt ? new Date(r.placedAt) : null;
      const movableAt =
        placedAt && definition ? new Date(placedAt.getTime() + definition.moveCooldownMs) : null;
      const score = scores[cosmeticScoreKey({ userId: user.id, ...r })];
      const hat = { ownerId: user.id, cosmeticId: r.cosmeticId, claimKey: r.claimKey };
      const entity =
        r.equippedToType && r.equippedToId
          ? entities.find((e) => e.entityType === r.equippedToType && e.entityId === r.equippedToId)
          : undefined;
      return {
        cosmeticId: r.cosmeticId,
        claimKey: r.claimKey,
        name: r.name,
        data: r.data,
        placedOn: entity ?? null,
        placedAt,
        movableAt,
        // Measured on the server's clock and capped at the cooldown, so the page can count it down
        // without comparing movableAt to a browser clock that may be minutes off.
        moveCooldownLeftMs:
          movableAt && definition
            ? Math.min(definition.moveCooldownMs, Math.max(0, movableAt.getTime() - now))
            : 0,
        ...hatScore(scored, season, hat, score, live),
      };
    });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

export async function getMyEventHatPlacementStats({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    await eventEngine.getReadableScoredEvent(event, user);
    return await getHatPlacementViews(event, user.id);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

type PlaceableUser = { id: number; isModerator?: boolean };
/** Set by the router from the credential; false shows covers as a stranger sees them. */
type CoverViews = { asOwner?: boolean };
const PLACEABLE_TYPES: CosmeticEntity[] = [
  CosmeticEntity.Image,
  CosmeticEntity.Model,
  CosmeticEntity.Article,
];

// The caller's own content a hat of this event can go on, newest first, per allowed type. Served to
// clients from before the picker's per-type tabs, which read getPlaceableEventContentPage.
export async function getPlaceableEventContent({
  event,
  user,
  asOwner = false,
}: EventInput & { user: PlaceableUser } & CoverViews) {
  try {
    await eventEngine.assertReadable(event, user);
    const types = getEventDecorationDefinition(event)?.entityTypes ?? [];
    const ids = await Promise.all(
      PLACEABLE_TYPES.filter((t) => types.includes(t)).map((entityType) =>
        placeableIds(entityType, user.id, undefined, PLACEABLE_PER_TYPE)
      )
    );
    return getPlaceableEntities(
      ids.flatMap((x) => x.entities),
      asOwner ? user : undefined
    );
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// One page of the caller's own content of one type that a hat of this event, or a frame, can go on.
export async function getPlaceableEventContentPage({
  event,
  entityType,
  cursor,
  user,
  asOwner = false,
}: PlaceableContentPageInput & { user: PlaceableUser } & CoverViews) {
  try {
    if (event) await eventEngine.assertReadable(event, user);
    const types = event ? getEventDecorationDefinition(event)?.entityTypes ?? [] : PLACEABLE_TYPES;
    if (!types.includes(entityType) || !PLACEABLE_TYPES.includes(entityType))
      return { items: [], nextCursor: null };
    const { entities, nextCursor } = await placeableIds(
      entityType,
      user.id,
      cursor,
      PLACEABLE_PER_TYPE
    );
    return {
      items: await getPlaceableEntities(entities, asOwner ? user : undefined),
      nextCursor,
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

const PLACEABLE_PER_TYPE = 24;

// Published, scanned content only: equipping does not check publish state (the editors offer a hat on
// a draft), so this is where a draft or a post scheduled for later is kept out. A creator's models
// and articles are read whole by userId and sorted either way, so they page by offset.
async function placeableIds(
  entityType: CosmeticEntity,
  userId: number,
  cursor: number | undefined,
  take: number
) {
  let ids: number[];
  if (entityType === CosmeticEntity.Image) {
    ids = await placeableImageIds(userId, cursor, take + 1);
  } else if (entityType === CosmeticEntity.Model) {
    const rows = await dbRead.model.findMany({
      where: { userId, status: ModelStatus.Published },
      select: { id: true },
      orderBy: [{ lastVersionAt: 'desc' }, { id: 'desc' }],
      skip: cursor ?? 0,
      take: take + 1,
    });
    ids = rows.map((r) => r.id);
  } else {
    const rows = await dbRead.article.findMany({
      where: { userId, status: ArticleStatus.Published },
      select: { id: true },
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      skip: cursor ?? 0,
      take: take + 1,
    });
    ids = rows.map((r) => r.id);
  }
  const page = ids.slice(0, take);
  const more = ids.length > take;
  return {
    entities: page.map((entityId) => ({ entityType, entityId })),
    nextCursor: !more
      ? null
      : entityType === CosmeticEntity.Image
      ? page[page.length - 1]
      : (cursor ?? 0) + take,
  };
}

// Newest post first, not newest upload: a scheduled post's images are uploaded days before it goes
// live, so by id they sit far below what the creator just posted. The cursor stays the last image
// id shown (the wire contract older clients send); its post's publishedAt is the keyset's first half.
async function placeableImageIds(userId: number, cursor: number | undefined, limit: number) {
  const now = new Date();
  let after = Prisma.empty;
  if (cursor !== undefined) {
    const [key] = await dbRead.$queryRaw<{ publishedAt: Date | null }[]>`
      SELECT p."publishedAt"
      FROM "Image" i
      JOIN "Post" p ON p.id = i."postId"
      WHERE i.id = ${cursor} AND i."userId" = ${userId}
    `;
    // The last image shown was deleted or unpublished since: no position to continue from.
    if (!key?.publishedAt) return [];
    after = Prisma.sql`
      AND p."publishedAt" <= ${key.publishedAt}
      AND (p."publishedAt", i.id) < (${key.publishedAt}, ${cursor})
    `;
  }
  const rows = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT i.id
    FROM "Post" p
    JOIN "Image" i ON i."postId" = p.id
    WHERE p."userId" = ${userId}
      AND p."publishedAt" <= ${now}
      AND i."userId" = ${userId}
      AND i.ingestion = 'Scanned'
      ${after}
    ORDER BY p."publishedAt" DESC, i.id DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => r.id);
}

// Title and cover image for each entity, in the order given. An entity with no usable cover (still
// scanning, or removed) is kept with a null image, so a worn hat never disappears from the list.
async function getPlaceableEntities(
  entities: { entityType: CosmeticEntity; entityId: number }[],
  viewer: PlaceableUser | undefined
) {
  if (!entities.length) return [];
  const modelIds = entities.filter((e) => e.entityType === 'Model').map((e) => e.entityId);
  const articleIds = entities.filter((e) => e.entityType === 'Article').map((e) => e.entityId);
  const [covers, models, articles] = await Promise.all([
    getEntityCoverImage({ entities, viewer }),
    modelIds.length
      ? dbRead.model.findMany({
          where: { id: { in: modelIds } },
          select: { id: true, name: true, type: true },
        })
      : [],
    articleIds.length
      ? dbRead.article.findMany({
          where: { id: { in: articleIds } },
          select: { id: true, title: true },
        })
      : [],
  ]);
  return entities.map(({ entityType, entityId }) => {
    const image = covers.find((c) => c.entityType === entityType && c.entityId === entityId);
    const model = entityType === 'Model' ? models.find((m) => m.id === entityId) : undefined;
    const title =
      entityType === 'Model'
        ? model?.name
        : entityType === 'Article'
        ? articles.find((a) => a.id === entityId)?.title
        : undefined;
    return {
      entityType,
      entityId,
      title: title ?? null,
      modelType: model?.type ?? null,
      image: image ?? null,
    };
  });
}

export async function getEventCosmeticScores({
  event,
  cosmetics,
  viewer,
  onDegraded,
}: EventInput & Viewer & OnDegraded & { cosmetics: CosmeticScoreKey[] }) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, viewer);
    return await getCosmeticScores(scored, cosmetics, onDegraded);
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// Which copy of the design is on the content: the live hat map's while the event scores, else the
// owner's only settled copy. Null when one owner has two copies of the design and the map does not
// say which: the popover then shows the hat and its owner without points.
async function wornHatInstance(
  scored: SeasonEvent,
  entity: { entityType: CosmeticEntity; entityId: number },
  worn: { ownerId: number; cosmeticId: number },
  onDegraded?: () => void
): Promise<Omit<EventHat, 'team'> | null> {
  try {
    const field = entityKey(entity.entityType as EventPointEntityType, entity.entityId);
    const value = await sysRedis.hGet(eventPointKeys(scored.name).hats, field);
    const mapped = value ? decodeHat(value) : undefined;
    if (mapped?.ownerId === worn.ownerId && mapped.cosmeticId === worn.cosmeticId)
      return { ...worn, claimKey: mapped.claimKey };
  } catch (error) {
    logSysRedisFailOpen('read-degraded', 'wornHatInstance', error, { event: scored.name });
    onDegraded?.();
  }
  const copies = (await getUserCosmeticScores(scored, worn.ownerId, onDegraded)).filter(
    (score) => score.cosmeticId === worn.cosmeticId
  );
  return copies.length === 1 ? { ...worn, claimKey: copies[0].claimKey } : null;
}

const UNSCORED_HAT = {
  topicId: null,
  points: 0,
  impressions: 0,
  reactions: 0,
  comments: 0,
  stickers: 0,
  remixes: 0,
};

// The hat of this event worn on one piece of content, who wears it and what the hat has earned
// everywhere it has been worn (totals are per hatField, with no entity), for the popover a click on
// a card's hat opens. Null when no hat of the event is on it, or when the content is not public: the
// answer is the same for every viewer and is edge-cached as such.
// Hats stay on content after the event, so the hat comes from the content's decoration, not the
// hat map the event stops keeping.
export async function getWornEventHat({
  event,
  entityType,
  entityId,
  viewer,
  onDegraded,
}: WornEventHatInput & Viewer & OnDegraded) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, viewer);
    const decoration = (await eventDecorationEntityCaches[entityType].fetch([entityId]))[entityId];
    if (!decoration || decoration.data.event !== event) return null;
    // A type with no cache is never public.
    const visible = await publicContentCaches[entityType]?.fetch([entityId]);
    if (!visible?.[entityId]) return null;
    const ownerId = decoration.userId;
    const hat = await wornHatInstance(
      scored,
      { entityType, entityId },
      { ownerId, cosmeticId: decoration.id },
      onDegraded
    );
    const key = hat && { userId: ownerId, cosmeticId: hat.cosmeticId, claimKey: hat.claimKey };
    const [users, profilePictures, scores, live] = await Promise.all([
      userBasicCache.fetch([ownerId]),
      profilePictureCache.fetch([ownerId]),
      key ? getCosmeticScores(scored, [key], onDegraded) : undefined,
      hat ? liveHatTotals(scored, [hat], onDegraded) : null,
    ]);
    const owner = users[ownerId];
    const team = decoration.data.team ?? null;
    return {
      cosmeticId: decoration.id,
      name: team ? hatDesignName(decoration.name, team) : decoration.name,
      team,
      url: decoration.data.url,
      owner:
        owner && !owner.deletedAt
          ? {
              id: owner.id,
              username: owner.username,
              image: owner.image,
              profilePicture: profilePictures[owner.id] ?? null,
            }
          : null,
      ...(hat && key
        ? hatScore(
            scored,
            eventPointSeason(scored.startDate, new Date()),
            hat,
            scores?.[cosmeticScoreKey(key)],
            live
          )
        : UNSCORED_HAT),
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// One page of a team's roster: the members who opted in, sorted, with their hats and points. Redis
// only (roster.ts) plus the user and cosmetic caches; a hidden member is in no set it reads.
export async function getTeamRoster({
  event,
  team,
  sort,
  cursor,
  limit,
  viewer,
}: TeamRosterInput & Viewer) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, viewer);
    if (!scored.teams.includes(team)) throw throwNotFoundError('That team does not exist');
    const season = eventPointSeason(scored.startDate, new Date());
    const page = await readRosterPage({
      event: scored.name,
      team,
      sort,
      season,
      startDate: scored.startDate,
      offset: cursor ?? 0,
      limit,
    });
    const userIds = page.rows.map((r) => r.userId);
    const [users, profilePictures, cosmetics] = await Promise.all([
      userBasicCache.fetch(userIds),
      profilePictureCache.fetch(userIds),
      cosmeticCache.fetch([...new Set(page.rows.flatMap((r) => r.hats.map((h) => h.id)))]),
    ]);
    const hatOf = ({ id, worn, price, picked }: RosterHat) => {
      const c = cosmetics[id];
      if (!c) return null;
      const data = (c.data ?? {}) as { url?: unknown; team?: unknown };
      return {
        cosmeticId: id,
        name: typeof data.team === 'string' ? hatDesignName(c.name, data.team) : c.name,
        url: typeof data.url === 'string' ? data.url : null,
        worn,
        price,
        picked: picked === true,
      };
    };
    const items = page.rows.flatMap((row) => {
      const user = users[row.userId];
      if (!user || user.deletedAt) return [];
      return [
        {
          user: {
            id: user.id,
            username: user.username,
            image: user.image,
            profilePicture: profilePictures[user.id] ?? null,
          },
          hats: row.hats.map(hatOf).filter(isDefined),
          hatCount: row.hatCount,
          points: row.points,
          joinedAt: row.joinedAt,
          // What the card subscribes to for its live total (roster.ts, push.ts).
          topicId: seasonOwnerTopicId(scored.name, row.userId, season),
        },
      ];
    });
    return { items, total: page.total, nextCursor: page.nextOffset };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// Whether the caller is listed on their team's roster, and whether they asked to be. Per user, never
// cached. The settings read is the cached one.
export async function getMyRosterStatus({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, user);
    const [team, settings] = await Promise.all([
      sysRedis.hGet(eventRosterKeys(scored.name).members, String(user.id)),
      getUserSettings(user.id),
    ]);
    return {
      optedIn: settings.eventRosterOptIn?.[scored.name] === true,
      listedTeam: rosterTeam(team),
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// Lists or unlists the caller on their team's roster. The setting is the durable record; the sync
// then writes or removes their entries, and lists them only if they joined and may earn.
export async function setRosterOptIn({
  event,
  optIn,
  user,
}: RosterOptInInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    const scored = await eventEngine.getReadableScoredEvent(event, user);
    await patchUserSettings(user.id, {
      mergeInto: { [ROSTER_SETTING]: { [scored.name]: optIn } },
      location: 'event.service:setRosterOptIn',
    });
    // Before the event's preview there is no roster yet: only the setting changes.
    const rosterEvent = (await rosterEvents()).find((e) => e.name === scored.name);
    if (rosterEvent) await syncRosterMembersWith(rosterEvent, [user.id], defaultRosterSyncDeps());
    const team = await sysRedis.hGet(eventRosterKeys(scored.name).members, String(user.id));
    return { optedIn: optIn, listedTeam: rosterTeam(team) };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

async function ownsShowcaseCosmetic(userId: number, event: string, cosmeticId: number) {
  const kind =
    event === SHOWCASE_ORNAMENT_EVENT
      ? stickerOrnamentEverSql()
      : Prisma.sql`c.type = 'ContentDecoration'::"CosmeticType" AND c.data ->> 'event' = ${event}`;
  const rows = await dbWrite.$queryRaw<{ ok: number }[]>`
    SELECT 1 AS ok
    FROM "UserCosmetic" uc
    JOIN "Cosmetic" c ON c.id = uc."cosmeticId"
    WHERE uc."userId" = ${userId} AND uc."cosmeticId" = ${cosmeticId} AND ${kind}
    LIMIT 1
  `;
  return rows.length > 0;
}

// The caller's showcase pick and the hat their avatar shows, from the primary: read right after they
// pick. `pick` is null when they never picked, cleared it, turned it off, or (ornament event) no longer
// hold it.
export async function getMyShowcaseHat({
  event,
  user,
}: EventInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    if (event === SHOWCASE_ORNAMENT_EVENT) {
      await eventEngine.assertReadable(event, user);
      const stored = (await getUserSettings(user.id))[SHOWCASE_SETTING]?.[event] ?? null;
      const off = stored === SHOWCASE_OFF;
      const pick = typeof stored === 'number' ? stored : null;
      // A revoked ornament leaves its pick in settings; it only shows while still held.
      const held = pick !== null && (await ownsShowcaseCosmetic(user.id, event, pick));
      return { pick: held ? pick : null, showing: held ? pick : null, off };
    }
    const scored = await eventEngine.getReadableScoredEvent(event, user);
    const [settings, resolved] = await Promise.all([
      getUserSettings(user.id),
      resolveShowcaseHatIds(scored.name, [user.id], dbWrite),
    ]);
    const stored = settings[SHOWCASE_SETTING]?.[scored.name] ?? null;
    const off = stored === SHOWCASE_OFF;
    return {
      pick: off ? null : stored,
      showing: resolved.get(user.id) ?? null,
      off,
    };
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}

// The hat the caller's avatar shows now, from the cache, for their own "You're on Team X" panels: the
// homepage block is one of them, so no primary read. Null when it is not on show.
export async function getMyShowcaseHatArt({ event, user }: EventInput & { user: { id: number } }) {
  if (event !== SHOWCASE_EVENT.name) return null;
  return getShowcaseHatForUser(user.id);
}

// Picks (or, with null, clears) the hat the caller's avatar shows during the event, or turns it off;
// in the ornament event the pick is an ornament, not drawn on the avatar. Only one of this event they
// hold now; it is a pointer, so nothing is copied, moved or scored.
export async function setShowcaseHat({
  event,
  cosmeticId,
  off,
  user,
}: ShowcaseHatInput & { user: { id: number; isModerator?: boolean } }) {
  try {
    const isOrnament = event === SHOWCASE_ORNAMENT_EVENT;
    if (event !== SHOWCASE_EVENT.name && !isOrnament)
      throw throwBadRequestError('This event has no showcase hat');
    if (isOrnament) {
      // Hanging closes at the event end; the pick stays open until the boards stop showing it.
      await eventEngine.assertReadable(event, user);
      if (!canPickShowcaseOrnament()) throw throwBadRequestError('Showcase picks have closed');
    } else await eventEngine.assertPlayable(event, user);
    if (typeof cosmeticId === 'number') {
      const owned = await ownsShowcaseCosmetic(user.id, event, cosmeticId);
      if (!owned)
        throw throwBadRequestError(`You don't have that ${isOrnament ? 'ornament' : 'hat'}`);
    }
    await patchUserSettings(user.id, {
      mergeInto: { [SHOWCASE_SETTING]: { [event]: off ? SHOWCASE_OFF : cosmeticId ?? null } },
      location: 'event.service:setShowcaseHat',
    });
    if (!isOrnament) {
      await refreshShowcaseHats([user.id]);
      // The creator card and profile header carry it; a listed member's roster card leads with it.
      await bustUserCreator(user.id);
      void syncEventRosterMember(user.id, { event, onlyIfListed: true });
    }
    return getMyShowcaseHat({ event, user });
  } catch (error) {
    throw getTRPCErrorFromUnknown(error);
  }
}
