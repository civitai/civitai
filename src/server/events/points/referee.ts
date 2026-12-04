import { randomUUID } from 'crypto';
import { chunk } from 'lodash-es';
import { TURF_CLAIM_KEY } from '~/server/events/turf/turf-map';
import type { EventScoring } from '~/server/events/base.event';
import { clickhouseLongQueries as clickhouse } from '~/server/clickhouse/client';
import { formatClickhouseDateTime64 } from '~/server/clickhouse/datetime';
import { dbRead, dbWrite } from '~/server/db/client';
import {
  eventPointKeys,
  eventPointSeason,
  eventPointsWindow,
  COUNT_BASE_MARK,
  countField,
  eventSeasonKeys,
  hatField,
  LIVE_BUCKET_MS,
  parseHatField,
  utcDay,
  TEAM_HOURS_CUT_FIELD,
  type EventPointSeason,
  type TotalScope,
} from '~/server/events/points/keys';
import {
  eventPointsRefereeSql,
  eventPointsRefereeUsersSql,
} from '~/server/events/points/referee.sql';
import {
  REFEREE_ACTOR_SHARDS,
  REFEREE_FULL_PLAN,
  inQuietHours,
  refereeShardMerge,
  type RefereeFullPlan,
  type RefereeRow,
} from '~/server/events/points/referee-shards';
import { drainEventPointsPush, markEventPointsDirty } from '~/server/events/points/push';
import type { EventPointType } from '~/server/events/points/types';
import { sysRedis } from '~/server/redis/client';
import { eventPointsExcludedFromSql } from '~/server/events/player-eligibility';
import { logSysRedisFailOpen } from '~/server/redis/fail-open-log';
import { logToAxiom } from '~/server/logging/client';
import { isClickHouseConnectionError, sleep } from '~/server/utils/errorHandling';
import { freezeEventAwards } from '~/server/events/scoring/freeze-event-awards';
import {
  clientAbortAfter,
  LONG_QUERY_PROGRESS_SETTINGS,
} from '~/server/events/points/clickhouse-limits';
import { loadTeamAwards } from '~/server/events/scoring/team-awards';
import type { TeamAward } from '~/server/events/base.event';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
// Settle only up to a bucket boundary this far back, so ledger rows still in ClickHouse's async
// insert buffer land before their bucket is settled.
const SETTLE_LAG_MS = 10 * 60 * 1000;
// The hour (UTC) whose run recomputes the whole season, picking up late removals and bans on days
// the hourly runs treat as final. If no whole-season settle has landed since it, the next hour's run
// is a whole-season one too, so one failed night does not wait a day.
const FULL_RECOMPUTE_HOUR = 3;
// Once the season has ended every run recomputes the whole season, until one of those fails or none
// has landed this long after the end. From then on it runs as the live season does (the day before
// the cut each hour, the whole season at FULL_RECOMPUTE_HOUR) until a whole-season one lands again.
const POST_SEASON_FULL_GRACE_MS = 3 * HOUR_MS;
// The winner is named on the first final run, so a final run must have every removal netted: one
// whole-season settle up to the finalize window's close. While none has, final is held past the close
// until a whole-season queue opened at the close could have landed (its runs counted in quiet hours
// only), plus three hours, then given on the hourly window's numbers with an alert, so a person can
// check the days it did not recompute before the result is used. Confined to quiet hours, a queue
// cannot make up a failed step in those three hours, so the hold counts one spare run: the winner's
// cosmetic cannot be taken back once granted.
export function finalHoldEnd(removeEnd: number, plan: RefereeFullPlan) {
  const runs = Math.ceil(plan.shards / plan.perRun) + (plan.quietHours ? 1 : 0);
  const first = Math.ceil(removeEnd / HOUR_MS) * HOUR_MS;
  let counted = 0;
  // Bounded, so quiet hours that never come cannot hang the settle: the hold then ends runs + 1 days
  // after the close.
  for (let hour = first; hour < first + (runs + 1) * DAY_MS; hour += HOUR_MS) {
    if (inQuietHours(plan, new Date(hour))) counted++;
    if (counted === runs) return hour + 3 * HOUR_MS;
  }
  return first + (runs + 1) * DAY_MS;
}
// Every ClickHouse query of one run together: a whole-season queue step (less
// REFEREE_HOURLY_RESERVE_S) and the hourly settle after it, or one whole-season settle when the plan
// takes the season in one run. It, the hat sync and the Postgres and Redis writes must stay under
// SETTLE_LOCK_S.
export const REFEREE_CLICKHOUSE_BUDGET_S = 35 * 60;
// Held back from a whole-season queue step for the hourly settle that follows it in the same run, so a
// slow or retried step fails on its own instead of leaving the live totals unsettled.
export const REFEREE_HOURLY_RESERVE_S = 10 * 60;
// The settle job's lock, shared with the self-heal so the two never settle at once. Keep it under the
// hourly cron, or a run is skipped while the last still holds it.
export const SETTLE_LOCK_S = 45 * 60;
// One missed hourly settle is normal lag; two means settles are failing.
export const STALE_CUT_ALERT_MS = 2 * 60 * 60 * 1000;

// Named in a failure's message, so the job's log can be joined to system.query_log on the node that ran it.
const refereeQueryId = (event: RefereeEvent, step: 'users' | 'settle', shard = '') =>
  `event-points-referee:${event.name}:${step}:${randomUUID()}${shard}`;
async function withQueryId<T>(queryId: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error) error.message = `${error.message} (query_id ${queryId})`;
    throw error;
  }
}

// The cap for the next referee query, on the server and on the client.
function queryLimit(deadline: number) {
  const seconds = Math.floor((deadline - Date.now()) / 1000);
  if (seconds < 1) throw new Error('Referee ClickHouse budget spent');
  return { seconds, signal: clientAbortAfter(seconds) };
}

export type RefereeEvent = {
  name: string;
  startDate: Date;
  endDate: Date;
  teams: readonly string[];
  previewFrom?: Date;
  scoring: EventScoring;
  // Finds an entrant's team when an award result is frozen.
  join?: { claimKey: string; design: string };
};

export type { RefereeRow };

const startOfUtcDay = (time: Date) =>
  new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), time.getUTCDate()));

// The season's window: the cut-off adds settle to (a bucket boundary at least SETTLE_LAG_MS in the
// past, never past the season's end), the cut-off removals settle to (the same boundary, but running
// on through the live season's finalize window), and the first day it recomputes: the day before the
// cut's day, or the whole season on the nightly full run and on every run once the season has ended.
// `final`: this run settles the live season's whole finalize window, so its totals are the final ones;
// `finalOnFallback`: final only because the hold (finalHoldEnd) ran out, with days it did not recompute.
export function refereeWindow(
  event: RefereeEvent,
  season: EventPointSeason,
  now: Date,
  // When the last whole-season settle landed (ms); absent when none is recorded.
  lastFullAt?: number,
  // When the last whole-season settle's ClickHouse query failed (ms); absent when none is recorded.
  lastFullFailedAt?: number,
  // The hourly window whatever the hour: the run that carries a whole-season queue settles it apart.
  hourly = false,
  plan = REFEREE_FULL_PLAN
) {
  const start = season === 'preview' ? event.previewFrom ?? event.startDate : event.startDate;
  const end = season === 'preview' ? event.startDate : event.endDate;
  const settled = Math.floor((now.getTime() - SETTLE_LAG_MS) / LIVE_BUCKET_MS) * LIVE_BUCKET_MS;
  const cut = new Date(Math.min(settled, end.getTime()));
  // A takedown in the finalize window must still net out the add it pairs with, before the winner
  // is decided on these totals.
  const removeEnd = season === 'live' ? eventPointsWindow(event).to.getTime() : end.getTime();
  const removeCut = new Date(Math.min(settled, removeEnd));
  const fullHour = startOfUtcDay(now).getTime() + FULL_RECOMPUTE_HOUR * HOUR_MS;
  // Once the season has ended a late removal can reach any day, so no day is final.
  const ended = settled >= end.getTime();
  const landed = lastFullAt ?? 0;
  const failedSinceEnd =
    (lastFullFailedAt ?? 0) >= end.getTime() && (lastFullFailedAt ?? 0) > landed;
  const full =
    !hourly &&
    (now.getUTCHours() === FULL_RECOMPUTE_HOUR ||
      (now.getUTCHours() === FULL_RECOMPUTE_HOUR + 1 && landed < fullHour) ||
      (ended &&
        !failedSinceEnd &&
        (landed >= end.getTime() || now.getTime() < end.getTime() + POST_SEASON_FULL_GRACE_MS)));
  const dayBefore = new Date(startOfUtcDay(cut).getTime() - DAY_MS);
  const recomputeFrom = full || dayBefore < start ? start : dayBefore;
  // The settled bucket of the run that recorded the last whole-season landing.
  const landedSettled = Math.floor((landed - SETTLE_LAG_MS) / LIVE_BUCKET_MS) * LIVE_BUCKET_MS;
  const netted = full || (landed > 0 && landedSettled >= removeEnd);
  const closed = season === 'live' && settled >= removeEnd;
  const final = closed && (netted || now.getTime() >= finalHoldEnd(removeEnd, plan));
  return {
    start,
    cut,
    removeCut,
    recomputeFrom,
    final,
    finalOnFallback: final && !netted,
    full,
  };
}

// Totals per hat, team and owner: the final days from the snapshot plus the recomputed rows.
// A row's per-type counts, keyed by the ledger's type names.
const ROW_COUNTS = {
  view: 'views',
  reaction: 'reactions',
  comment: 'comments',
  sticker: 'stickers',
  remix: 'remixes',
  modelLike: 'modelLikes',
} as const satisfies Record<EventPointType, keyof RefereeRow>;

export function refereeTotals(
  rows: Pick<
    RefereeRow,
    'userId' | 'cosmeticId' | 'claimKey' | 'team' | 'points' | (typeof ROW_COUNTS)[EventPointType]
  >[]
) {
  const totals: Record<TotalScope, Map<string, number>> = {
    hat: new Map(),
    team: new Map(),
    owner: new Map(),
    count: new Map(),
  };
  const add = (scope: TotalScope, key: string, points: number) =>
    totals[scope].set(key, (totals[scope].get(key) ?? 0) + points);
  for (const r of rows) {
    if (!r.points) continue;
    const hat = { ownerId: r.userId, cosmeticId: r.cosmeticId, claimKey: r.claimKey };
    add('hat', hatField(hat), r.points);
    add('team', r.team, r.points);
    add('owner', String(r.userId), r.points);
    for (const [type, column] of Object.entries(ROW_COUNTS) as [
      EventPointType,
      (typeof ROW_COUNTS)[EventPointType]
    ][])
      if (r[column]) add('count', countField(type, hat), r[column]);
  }
  return totals;
}

// Hats whose shown total moves when the base is replaced: shown before = old base plus the live
// buckets this run settles; shown after = new base.
export function changedHats(
  oldBase: Record<string, string>,
  settledLive: Record<string, string>[],
  newBase: Map<string, number>
) {
  const before = new Map<string, number>();
  for (const source of [oldBase, ...settledLive])
    for (const [field, value] of Object.entries(source))
      before.set(field, (before.get(field) ?? 0) + (Number(value) || 0));
  const changed: string[] = [];
  for (const field of new Set([...before.keys(), ...newBase.keys()]))
    if ((before.get(field) ?? 0) !== (newBase.get(field) ?? 0)) changed.push(field);
  return changed;
}

type Window = ReturnType<typeof refereeWindow>;

export function refereeQueryParams(
  event: RefereeEvent,
  window: Window,
  liveWeights: Record<string, string> | undefined,
  restricted: { hidden: RestrictedUser[]; newAccountMinId: number },
  shard = { actorShards: 1, actorShard: 0 }
) {
  const types = Object.entries(event.scoring.types).filter(([, rule]) => !!rule);
  return {
    event: event.name,
    seasonStart: formatClickhouseDateTime64(window.start),
    recomputeFrom: formatClickhouseDateTime64(window.recomputeFrom),
    cut: formatClickhouseDateTime64(window.cut),
    removeCut: formatClickhouseDateTime64(window.removeCut),
    cap: event.scoring.capPerActorPerOwnerPerDay,
    types: types.map(([type]) => type),
    // The live weights, so the referee and the live totals agree; the config fills any gap.
    weights: types.map(([type, rule]) => {
      const live = liveWeights?.[type] != null ? Number(liveWeights[type]) : NaN;
      return Number.isFinite(live) ? live : rule!.weight;
    }),
    dailyTypes: types.filter(([, rule]) => rule!.once === 'day').map(([type]) => type),
    restrictedUsers: restricted.hidden.map((u) => u.id),
    // Aligned with restrictedUsers: from when each is restricted, in epoch ms (0: the whole season).
    restrictedFrom: restricted.hidden.map((u) => u.fromMs),
    newAccountMinId: restricted.newAccountMinId,
    ...shard,
  };
}

const MAX_INT32 = 2147483647;

type RestrictedUser = { id: number; fromMs: number };

// Who must not earn or give points. Hidden (banned, deleted, excluded from event points), each from
// their exclusion start (eventPointsExcludedFromSql): looked up in Postgres among the people the
// recomputed rows involve. New accounts: every id from the first
// account registered inside the new-account window, since ids are assigned in registration order.
// A threshold, not a list: a month of signups is ~250k ids, past what fits in a query's URL.
async function restrictedUsers(event: RefereeEvent, window: Window, deadline: number) {
  if (!clickhouse) throw new Error('ClickHouse is not configured');
  const params = refereeQueryParams(event, window, undefined, {
    hidden: [],
    newAccountMinId: MAX_INT32,
  });
  const limit = queryLimit(deadline);
  const queryId = refereeQueryId(event, 'users');
  const result = await withQueryId(queryId, () =>
    clickhouse!.query({
      query: eventPointsRefereeUsersSql,
      format: 'JSONEachRow',
      query_id: queryId,
      abort_signal: limit.signal,
      clickhouse_settings: {
        max_execution_time: limit.seconds,
        ...LONG_QUERY_PROGRESS_SETTINGS,
      },
      query_params: params,
    })
  );
  const [users] = await withQueryId(queryId, () =>
    result.json<{ actors: number[]; owners: number[] }>()
  );
  const ids = [...new Set([...(users?.actors ?? []), ...(users?.owners ?? [])].map(Number))];

  const newAccountCutoff = new Date(
    event.startDate.getTime() - event.scoring.newAccountDays * DAY_MS
  );
  const hidden: RestrictedUser[] = [];
  let newAccountMinId = MAX_INT32;
  for (const part of chunk(ids, 10_000)) {
    const rows = await dbRead.$queryRaw<{ id: number; fromMs: bigint | number; isNew: boolean }[]>`
      SELECT id, (extract(epoch FROM "from"::timestamp) * 1000)::bigint AS "fromMs", "isNew"
      FROM (
        SELECT u.id, ${eventPointsExcludedFromSql()} AS "from",
          u."createdAt" >= ${newAccountCutoff} AS "isNew"
        FROM "User" u
        WHERE u.id = ANY(${part}::int[])
      ) restricted
      WHERE "from" IS NOT NULL
    `;
    hidden.push(...rows.map((r) => ({ id: r.id, fromMs: Number(r.fromMs) })));
    for (const r of rows) if (r.isNew) newAccountMinId = Math.min(newAccountMinId, r.id);
  }

  // Ordered by createdAt with the deletedAt filter so it walks the partial createdAt index; min(id)
  // would scan the primary key from the oldest account. The filter skips deleted accounts, which are
  // restricted only from their delete day, so a deleted new account found above lowers the threshold
  // to its id: it gives nothing before its delete either.
  const [first] = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT id FROM "User"
    WHERE "createdAt" >= ${newAccountCutoff} AND "deletedAt" IS NULL
    ORDER BY "createdAt"
    LIMIT 1
  `;
  return { hidden, newAccountMinId: Math.min(newAccountMinId, first?.id ?? MAX_INT32) };
}

type RefereeInputs = {
  weights: Record<string, string>;
  restricted: Awaited<ReturnType<typeof restrictedUsers>>;
};

async function refereeInputs(
  event: RefereeEvent,
  window: Window,
  deadline: number
): Promise<RefereeInputs> {
  const [weights, restricted] = await Promise.all([
    sysRedis.hGetAll(eventPointKeys(event.name).weights),
    restrictedUsers(event, window, deadline),
  ]);
  return { weights, restricted };
}

export async function queryReferee(
  event: RefereeEvent,
  window: Window,
  deadline = Date.now() + REFEREE_CLICKHOUSE_BUDGET_S * 1000,
  // Settle only some of the shards, with inputs fixed earlier (a whole-season queue's).
  part?: { shards: number; only: number[]; inputs: RefereeInputs; gapMs?: number },
  wait = sleep
) {
  if (!clickhouse) throw new Error('ClickHouse is not configured');
  const { weights, restricted } = part?.inputs ?? (await refereeInputs(event, window, deadline));
  const shards = part?.shards ?? REFEREE_ACTOR_SHARDS;
  const only = part?.only ?? [...Array(shards).keys()];
  // One after another: run together they would hold as much memory as the single query.
  const merge = refereeShardMerge();
  let longestShardMs = 0;
  for (const shard of only) {
    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      try {
        merge.add(await settleShard(event, window, weights, restricted, shard, shards, deadline));
        longestShardMs = Math.max(longestShardMs, Date.now() - started);
        if (part?.gapMs) await wait(part.gapMs);
        break;
      } catch (error) {
        const backoffMs = SHARD_RETRY_BACKOFF_MS[attempt - 1];
        // A retry must leave time for a whole shard: one cut short by the budget is lost anyway.
        const needMs = Math.max(longestShardMs, Date.now() - started, SHARD_RETRY_MIN_MS);
        if (
          !isRetryableShardError(error) ||
          backoffMs === undefined ||
          deadline - Date.now() < backoffMs + needMs
        )
          throw error;
        logToAxiom({
          type: 'warning',
          name: 'event-points-referee-retry',
          event: event.name,
          message: error instanceof Error ? error.message : String(error),
          payload: { shard: `${shard + 1}of${shards}`, attempt, backoffMs },
        });
        await wait(backoffMs);
      }
    }
  }
  return merge.rows();
}

// The ClickHouse server stops the query using the most memory when the server as a whole runs out
// (OvercommitTracker), whatever else caused it. A shard is independent of the others, so only it is
// run again; the shards already merged stand.
const SHARD_RETRY_BACKOFF_MS = [60_000, 180_000];
const SHARD_RETRY_MIN_MS = 3 * 60_000;
function isRetryableShardError(error: unknown) {
  if (isClickHouseConnectionError(error)) return true;
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return code === '241' || (typeof message === 'string' && /memory limit exceeded/i.test(message));
}

async function settleShard(
  event: RefereeEvent,
  window: Window,
  weights: Record<string, string>,
  restricted: Awaited<ReturnType<typeof restrictedUsers>>,
  shard: number,
  shards: number,
  deadline: number
) {
  const limit = queryLimit(deadline);
  const queryId = refereeQueryId(event, 'settle', `:${shard + 1}of${shards}`);
  const result = await withQueryId(queryId, () =>
    clickhouse!.query({
      query: eventPointsRefereeSql,
      format: 'JSONEachRow',
      query_id: queryId,
      abort_signal: limit.signal,
      clickhouse_settings: {
        max_execution_time: limit.seconds,
        ...LONG_QUERY_PROGRESS_SETTINGS,
        // The server's memory is shared with other work: spill a shard's grouping and sorting to
        // disk well before it could crowd the server.
        max_bytes_before_external_group_by: '2000000000',
        max_bytes_before_external_sort: '2000000000',
      },
      query_params: refereeQueryParams(event, window, weights, restricted, {
        actorShards: shards,
        actorShard: shard,
      }),
    })
  );
  return withQueryId(queryId, () => result.json<Record<string, unknown>>());
}

// The durable record: one row per hat per day, which the standings, the winner and the per-hat
// counts read. Recomputing a day replaces it, so a rerun never double counts. Days before
// recomputeFrom are left as they are.
async function writeDailySnapshot(event: RefereeEvent, window: Window, rows: RefereeRow[]) {
  await dbWrite.$transaction([
    dbWrite.$executeRaw`
      DELETE FROM "EventCosmeticScoreDaily"
      WHERE event = ${event.name}
        AND day >= ${utcDay(window.recomputeFrom)}::date AND day <= ${utcDay(window.cut)}::date
    `,
    ...chunk(rows, 5000).map(
      (part) => dbWrite.$executeRaw`
        INSERT INTO "EventCosmeticScoreDaily"
          (event, day, "userId", "cosmeticId", "claimKey", team, impressions, "anonImpressions",
           reactions, comments, stickers, remixes, "modelLikes", points)
        SELECT ${event.name}, u.day, u."userId", u."cosmeticId", u."claimKey", u.team, u.views, 0,
          u.reactions, u.comments, u.stickers, u.remixes, u."modelLikes", u.points
        FROM unnest(
          ${part.map((r) => r.day)}::date[],
          ${part.map((r) => r.userId)}::int[],
          ${part.map((r) => r.cosmeticId)}::int[],
          ${part.map((r) => r.claimKey)}::text[],
          ${part.map((r) => r.team)}::text[],
          ${part.map((r) => r.views)}::int[],
          ${part.map((r) => r.reactions)}::int[],
          ${part.map((r) => r.comments)}::int[],
          ${part.map((r) => r.stickers)}::int[],
          ${part.map((r) => r.remixes)}::int[],
          ${part.map((r) => r.modelLikes)}::int[],
          ${part.map((r) => r.points)}::int[]
        ) AS u(day, "userId", "cosmeticId", "claimKey", team, views, reactions, comments, stickers,
               remixes, "modelLikes", points)
      `
    ),
  ]);
}

// A whole-season settle spread over runs. Its shards are staged under their own event names, never
// read as the event's: the summed rows under stageEvent, and one row per landed shard under
// landedEvent (userId -1 - shard, so no user's), written in the same transaction as the shard's sums.
// That row's primary key makes a shard landing twice fail rather than count twice.
export type RefereeFullQueue = {
  // The run that opened it (ms): recorded as the whole-season landing once it is promoted.
  at: number;
  start: string;
  cut: string;
  removeCut: string;
  shards: number;
  inputs: RefereeInputs;
};

export const refereeStageEvents = (event: RefereeEvent, season: EventPointSeason) => ({
  stageEvent: `${event.name}~full-stage~${season}`,
  landedEvent: `${event.name}~full-landed~${season}`,
});

function queueWindow(queue: RefereeFullQueue): Window {
  const start = new Date(queue.start);
  return {
    start,
    cut: new Date(queue.cut),
    removeCut: new Date(queue.removeCut),
    recomputeFrom: start,
    final: false,
    finalOnFallback: false,
    full: true,
  };
}

async function readFullQueue(key: ReturnType<typeof eventSeasonKeys>['fullQueue']) {
  try {
    const raw = await sysRedis.get(key);
    const queue = raw ? (JSON.parse(raw) as RefereeFullQueue) : undefined;
    return queue?.at && queue.inputs ? queue : undefined;
  } catch {
    return undefined;
  }
}

async function clearFullStage(event: RefereeEvent, season: EventPointSeason) {
  const { stageEvent, landedEvent } = refereeStageEvents(event, season);
  await dbWrite.$executeRaw`
    DELETE FROM "EventCosmeticScoreDaily" WHERE event IN (${stageEvent}, ${landedEvent})
  `;
}

async function landedShards(event: RefereeEvent, season: EventPointSeason) {
  const { landedEvent } = refereeStageEvents(event, season);
  const rows = await dbWrite.$queryRaw<{ shard: number }[]>`
    SELECT (-1 - "userId")::int AS shard FROM "EventCosmeticScoreDaily" WHERE event = ${landedEvent}
  `;
  return new Set(rows.map((r) => Number(r.shard)));
}

async function stageShards(
  event: RefereeEvent,
  season: EventPointSeason,
  queue: RefereeFullQueue,
  shards: number[],
  rows: RefereeRow[]
) {
  const { stageEvent, landedEvent } = refereeStageEvents(event, season);
  await dbWrite.$transaction([
    dbWrite.$executeRaw`
      INSERT INTO "EventCosmeticScoreDaily" (event, day, "userId", "cosmeticId", "claimKey", team)
      SELECT ${landedEvent}, ${utcDay(new Date(queue.start))}::date, -1 - s, 0, '', ''
      FROM unnest(${shards}::int[]) AS s
    `,
    ...chunk(rows, 5000).map(
      (part) => dbWrite.$executeRaw`
        INSERT INTO "EventCosmeticScoreDaily" AS d
          (event, day, "userId", "cosmeticId", "claimKey", team, impressions, "anonImpressions",
           reactions, comments, stickers, remixes, "modelLikes", points)
        SELECT ${stageEvent}, u.day, u."userId", u."cosmeticId", u."claimKey", u.team, u.views, 0,
          u.reactions, u.comments, u.stickers, u.remixes, u."modelLikes", u.points
        FROM unnest(
          ${part.map((r) => r.day)}::date[],
          ${part.map((r) => r.userId)}::int[],
          ${part.map((r) => r.cosmeticId)}::int[],
          ${part.map((r) => r.claimKey)}::text[],
          ${part.map((r) => r.team)}::text[],
          ${part.map((r) => r.views)}::int[],
          ${part.map((r) => r.reactions)}::int[],
          ${part.map((r) => r.comments)}::int[],
          ${part.map((r) => r.stickers)}::int[],
          ${part.map((r) => r.remixes)}::int[],
          ${part.map((r) => r.modelLikes)}::int[],
          ${part.map((r) => r.points)}::int[]
        ) AS u(day, "userId", "cosmeticId", "claimKey", team, views, reactions, comments, stickers,
               remixes, "modelLikes", points)
        ON CONFLICT (event, "userId", "cosmeticId", "claimKey", day) DO UPDATE SET
          impressions = d.impressions + EXCLUDED.impressions,
          reactions = d.reactions + EXCLUDED.reactions,
          comments = d.comments + EXCLUDED.comments,
          stickers = d.stickers + EXCLUDED.stickers,
          remixes = d.remixes + EXCLUDED.remixes,
          "modelLikes" = d."modelLikes" + EXCLUDED."modelLikes",
          points = d.points + EXCLUDED.points
      `
    ),
  ]);
}

// The stage replaces the queue's days in the snapshot, as writeDailySnapshot would have, in one
// transaction, and only with every shard landed.
async function promoteFullStage(
  event: RefereeEvent,
  season: EventPointSeason,
  queue: RefereeFullQueue
) {
  const { stageEvent, landedEvent } = refereeStageEvents(event, season);
  const window = queueWindow(queue);
  const [{ landed }] = await dbWrite.$queryRaw<{ landed: number }[]>`
    SELECT count(*)::int AS landed FROM "EventCosmeticScoreDaily" WHERE event = ${landedEvent}
  `;
  if (Number(landed) !== queue.shards) return false;
  await dbWrite.$transaction([
    dbWrite.$executeRaw`
      DELETE FROM "EventCosmeticScoreDaily"
      WHERE event = ${event.name}
        AND day >= ${utcDay(window.recomputeFrom)}::date AND day <= ${utcDay(window.cut)}::date
    `,
    dbWrite.$executeRaw`
      INSERT INTO "EventCosmeticScoreDaily"
        (event, day, "userId", "cosmeticId", "claimKey", team, impressions, "anonImpressions",
         reactions, comments, stickers, remixes, "modelLikes", points)
      SELECT ${event.name}, day, "userId", "cosmeticId", "claimKey", team, impressions, 0,
        reactions, comments, stickers, remixes, "modelLikes", points
      FROM "EventCosmeticScoreDaily"
      WHERE event = ${stageEvent}
    `,
    dbWrite.$executeRaw`
      DELETE FROM "EventCosmeticScoreDaily" WHERE event IN (${stageEvent}, ${landedEvent})
    `,
  ]);
  return true;
}

// Carries the whole-season queue a step: opens one when this run is whole-season and none is open,
// settles the next plan.perRun shards, and promotes the stage once every shard has landed. A queue
// whose cut's day is older than the day before this run's is dropped, since the hourly window no
// longer reaches back to its last day. Returns when the promoted queue was opened (ms), if it was.
async function runFullQueue(
  event: RefereeEvent,
  season: EventPointSeason,
  now: Date,
  window: Window,
  plan: RefereeFullPlan,
  deadline: number
) {
  // Whole-season shards run only while the servers are quiet; a queue waits for the next window.
  if (!inQuietHours(plan, now)) return undefined;
  const keys = eventSeasonKeys(event.name, season);
  let queue = await readFullQueue(keys.fullQueue);
  // Once the finalize window has closed, a queue cut before the close can never net its last
  // removals, so it gives way to one that can.
  const removeEnd = eventPointsWindow(event).to.getTime();
  const preClose =
    season === 'live' &&
    window.removeCut.getTime() >= removeEnd &&
    Date.parse(queue?.removeCut ?? '') < removeEnd;
  if (
    queue &&
    (queue.start !== window.start.toISOString() ||
      queue.shards !== plan.shards ||
      preClose ||
      startOfUtcDay(new Date(queue.cut)).getTime() < startOfUtcDay(window.cut).getTime() - DAY_MS)
  ) {
    logToAxiom({
      type: 'warning',
      name: 'event-points-referee-queue-dropped',
      event: event.name,
      season,
      payload: { openedAt: new Date(queue.at).toISOString() },
    });
    queue = undefined;
    await sysRedis.del(keys.fullQueue);
  }
  if (!queue) {
    if (!window.full) return undefined;
    // Leftovers of a queue that never promoted must not join this one.
    await clearFullStage(event, season);
    queue = {
      at: now.getTime(),
      start: window.start.toISOString(),
      cut: window.cut.toISOString(),
      removeCut: window.removeCut.toISOString(),
      shards: plan.shards,
      inputs: await refereeInputs(event, window, deadline),
    };
    await sysRedis.set(keys.fullQueue, JSON.stringify(queue));
  }
  const landed = await landedShards(event, season);
  const next = [...Array(queue.shards).keys()].filter((s) => !landed.has(s)).slice(0, plan.perRun);
  if (next.length) {
    const rows = await queryReferee(event, queueWindow(queue), deadline, {
      shards: queue.shards,
      only: next,
      inputs: queue.inputs,
      gapMs: plan.gapMs,
    });
    await stageShards(event, season, queue, next, rows);
  }
  if (!(await promoteFullStage(event, season, queue))) return undefined;
  await sysRedis.del(keys.fullQueue);
  return queue.at;
}

// Per-hat points on the days this run leaves final, from the snapshot.
async function finalDayTotals(event: RefereeEvent, window: Window) {
  if (window.recomputeFrom <= window.start) return [];
  return dbWrite.$queryRaw<
    {
      userId: number;
      cosmeticId: number;
      claimKey: string;
      team: string;
      points: number;
      views: number;
      reactions: number;
      comments: number;
      stickers: number;
      remixes: number;
      modelLikes: number;
    }[]
  >`
    SELECT "userId", "cosmeticId", "claimKey", min(team) AS team, sum(points)::int AS points,
      sum(impressions)::int AS views, sum(reactions)::int AS reactions,
      sum(comments)::int AS comments, sum(stickers)::int AS stickers,
      sum(remixes)::int AS remixes, sum("modelLikes")::int AS "modelLikes"
    FROM "EventCosmeticScoreDaily"
    WHERE event = ${event.name}
      AND day >= ${utcDay(window.start)}::date AND day < ${utcDay(window.recomputeFrom)}::date
    GROUP BY "userId", "cosmeticId", "claimKey"
  `;
}

// Every day the run recomputed, empty days included, so a day that lost all its points is cleared.
export function teamHoursByDay(
  window: Pick<Window, 'recomputeFrom' | 'cut'>,
  rows: Pick<RefereeRow, 'day' | 'team' | 'hours'>[],
  awards: readonly TeamAward[] = []
) {
  const days = new Map<string, Record<string, number[]>>();
  for (
    let t = startOfUtcDay(window.recomputeFrom).getTime();
    t <= window.cut.getTime();
    t += DAY_MS
  )
    days.set(utcDay(new Date(t)), {});
  const awarded = awards.map(({ team, points, at }) => ({
    day: utcDay(at),
    team,
    hours: { [at.getUTCHours()]: points },
  }));
  for (const { day, team, hours } of [...rows, ...awarded]) {
    const teams = days.get(day);
    if (!teams) continue;
    const byHour = (teams[team] ??= new Array<number>(24).fill(0));
    for (const [hour, points] of Object.entries(hours)) byHour[Number(hour)] += points;
  }
  return days;
}

async function writeTeamHours(event: RefereeEvent, window: Window, rows: RefereeRow[]) {
  // Points earned by play only. Team awards (a Crucible's lump sum) count in totals and standings,
  // but one hour of hundreds of thousands would flatten every other hour of the chart.
  const days = teamHoursByDay(window, rows);
  await sysRedis.hSet(eventSeasonKeys(event.name, 'live').teamHours, {
    ...Object.fromEntries([...days].map(([day, teams]) => [day, JSON.stringify(teams)])),
    [TEAM_HOURS_CUT_FIELD]: window.cut.toISOString(),
  });
}

export type RefereeRedis = Pick<typeof sysRedis, 'get' | 'hGetAll' | 'del' | 'hSet' | 'multi'>;

const TMP_SUFFIX = ':next';

// Replaces the live base with the referee's totals and moves the cut, in one MULTI, so a reader
// never sees the new base with the old cut (which would count the settled buckets twice). Returns the
// hats whose shown total moved, so the correction can be pushed.
export async function resetLiveBase(
  redis: RefereeRedis,
  event: { name: string },
  season: EventPointSeason,
  { cut, removeCut }: Pick<Window, 'cut' | 'removeCut'>,
  totals: ReturnType<typeof refereeTotals>
) {
  const keys = eventSeasonKeys(event.name, season);
  const oldCutBucket = Number((await redis.get(keys.cut)) ?? 0);
  // Rounded up: a season end inside a bucket settles all of it, since nothing after the end is live.
  const newCutBucket = Math.ceil(cut.getTime() / LIVE_BUCKET_MS);

  const oldHatBase = (await redis.hGetAll(keys.base('hat'))) ?? {};
  const settledKeys: ReturnType<typeof keys.live>[] = [];
  if (oldCutBucket)
    for (let b = oldCutBucket; b < newCutBucket; b++) settledKeys.push(keys.live(b, 'hat'));
  const settled = await Promise.all(
    settledKeys.map(async (key) => (await redis.hGetAll(key)) ?? {})
  );
  const changed = oldCutBucket
    ? changedHats(oldHatBase, settled, totals.hat)
    : [...totals.hat.keys()];

  const scopes: TotalScope[] = ['hat', 'team', 'owner', 'count'];
  const bases = { ...totals, count: new Map([...totals.count, [COUNT_BASE_MARK, 1]]) };
  for (const scope of scopes) {
    const tmp = `${keys.base(scope)}${TMP_SUFFIX}` as const;
    await redis.del(tmp);
    for (const part of chunk([...bases[scope].entries()], 1000))
      await redis.hSet(tmp, Object.fromEntries(part.map(([k, v]) => [k, String(v)])));
  }
  const multi = redis.multi();
  for (const scope of scopes) {
    const tmp = `${keys.base(scope)}${TMP_SUFFIX}`;
    if (bases[scope].size) multi.rename(tmp, keys.base(scope));
    else multi.del(keys.base(scope));
  }
  multi.set(keys.cut, String(newCutBucket));
  multi.set(keys.removeCut, String(removeCut.getTime()));
  await multi.exec();
  return changed;
}

// Measured against the removal cut a run should reach, not the clock, so a fully settled season never
// trips it. The cut stops at the season's end, so it could not see a stuck finalize window.
export async function alertOnStaleCut(
  redis: Pick<RefereeRedis, 'get'>,
  event: { name: string },
  season: EventPointSeason,
  removeCut: Date
) {
  const keys = eventSeasonKeys(event.name, season);
  const [cutBucket, settledTo] = await Promise.all([
    redis.get(keys.cut),
    redis.get(keys.removeCut),
  ]);
  // Bases written before removeCut existed: their cut is where removals were settled to.
  const stored = Number(settledTo ?? 0) || Number(cutBucket ?? 0) * LIVE_BUCKET_MS;
  if (!stored) return;
  const lagMs = removeCut.getTime() - stored;
  if (lagMs <= STALE_CUT_ALERT_MS) return;
  logToAxiom({
    type: 'error',
    name: 'event-points-cut-stale',
    event: event.name,
    season,
    cutAgeMinutes: Math.round(lagMs / 60_000),
    storedCut: new Date(stored).toISOString(),
  });
}

// Settles one season of a scored event: recompute the open days from the ledger, write them to the
// daily snapshot, and reset the live base to the season's total. Returns what it did, for the job log.
export async function runEventPointsReferee(
  event: RefereeEvent,
  season: EventPointSeason,
  now = new Date(),
  // Shared by every settle under one hold of the lock, so a run settling several events stays in it.
  deadline = Date.now() + REFEREE_CLICKHOUSE_BUDGET_S * 1000,
  plan = REFEREE_FULL_PLAN
) {
  const keys = eventSeasonKeys(event.name, season);
  // Unread, they count as none recorded: the hour after FULL_RECOMPUTE_HOUR then runs whole-season,
  // and once the season has ended, so does every run until POST_SEASON_FULL_GRACE_MS.
  let lastFullAt: number | undefined;
  let lastFullFailedAt: number | undefined;
  try {
    const [fullAt, fullFailedAt] = await Promise.all([
      sysRedis.get(keys.fullAt),
      sysRedis.get(keys.fullFailedAt),
    ]);
    lastFullAt = Number(fullAt) || undefined;
    lastFullFailedAt = Number(fullFailedAt) || undefined;
  } catch {}
  const recordFullFailed = async () => {
    // Only decides whether a run after the season's end falls back to the hourly window.
    try {
      await sysRedis.set(keys.fullFailedAt, String(now.getTime()));
    } catch (writeError) {
      logSysRedisFailOpen('write-degraded', 'refereeFullFailedAt', writeError, {
        event: event.name,
      });
    }
  };
  let window = refereeWindow(event, season, now, lastFullAt, lastFullFailedAt, false, plan);
  if (window.cut <= window.start) return { season, rows: 0, changed: 0, final: false };
  await alertOnStaleCut(sysRedis, event, season, window.removeCut);
  // Spread over runs, the whole-season settle is a queue this run carries a step before it settles
  // the hourly window. A failed step leaves the queue for the next run, and this run's hourly settle
  // still goes ahead.
  let queueLanded = false;
  if (plan.perRun < plan.shards) {
    try {
      const openedAt = await runFullQueue(
        event,
        season,
        now,
        window,
        plan,
        deadline - REFEREE_HOURLY_RESERVE_S * 1000
      );
      if (openedAt) {
        queueLanded = true;
        lastFullAt = openedAt;
        try {
          await sysRedis.set(keys.fullAt, String(openedAt));
        } catch (error) {
          logSysRedisFailOpen('write-degraded', 'refereeFullAt', error, { event: event.name });
        }
      }
    } catch (error) {
      await recordFullFailed();
      lastFullFailedAt = now.getTime();
      logToAxiom({
        type: 'error',
        name: 'event-points-referee-queue',
        event: event.name,
        season,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    window = refereeWindow(event, season, now, lastFullAt, lastFullFailedAt, true, plan);
  }
  let rows: Awaited<ReturnType<typeof queryReferee>>;
  try {
    rows = await queryReferee(event, window, deadline);
  } catch (error) {
    if (window.full) await recordFullFailed();
    throw error;
  }
  // Before the snapshot: if an award source can't be read, the settle stops here and the last good
  // base stands, rather than publishing totals that are missing awards.
  await freezeEventAwards(event, now);
  // A preview's cut never passes the start, so no award reaches its base.
  const awards = await loadTeamAwards(event, window.cut);
  await writeDailySnapshot(event, window, rows);
  // Read by the next runs: whether the hour after the nightly one, and every run after the season's
  // end, runs whole-season, and whether a final run has its removals netted. Unwritten, the next
  // runs settle the whole season again, so it must not fail this one.
  if (window.full)
    try {
      await sysRedis.set(keys.fullAt, String(now.getTime()));
    } catch (error) {
      logSysRedisFailOpen('write-degraded', 'refereeFullAt', error, { event: event.name });
    }
  // A winner is about to be named on days this run did not recompute, so a person must check them.
  if (window.finalOnFallback)
    logToAxiom({
      type: 'error',
      name: 'event-points-referee-final-on-fallback',
      event: event.name,
      payload: {
        recomputeFrom: window.recomputeFrom.toISOString(),
        cut: window.removeCut.toISOString(),
        lastFullAt: lastFullAt ? new Date(lastFullAt).toISOString() : null,
      },
    });
  const final = await finalDayTotals(event, window);
  const totals = refereeTotals([...final, ...rows]);
  for (const { team, points } of awards)
    totals.team.set(team, (totals.team.get(team) ?? 0) + points);
  const changed = await resetLiveBase(sysRedis, event, season, window, totals);
  // This runs in a job: its corrections go out before it returns, not on a later window, except the
  // team totals while another server holds their push lease: this server retries those on its own
  // timer a window later, so it relies on the job running in a long-lived app process. A season's
  // corrections are pushed while it is the current one: the preview's settle after the start would
  // go to the live topics. `unpushed` counts those the pusher refused (paused or off). What the
  // drain leaves unsent it logs itself.
  let unpushed = 0;
  if (season === eventPointSeason(event.startDate, now) && changed.length) {
    for (const field of changed) {
      const hat = parseHatField(field);
      // Turf credits have no live hat bucket, so every one reads as changed here, and none has a hat
      // card on screen: marking them would crowd real hats out of the dirty set.
      if (hat?.claimKey === TURF_CLAIM_KEY) continue;
      if (!hat || !markEventPointsDirty(event, hat, now)) unpushed++;
    }
    await drainEventPointsPush();
  }
  // Feeds only the chart: a failed write must not fail a settle that has already landed.
  if (season === 'live')
    await writeTeamHours(event, window, rows).catch((error) =>
      logSysRedisFailOpen('write-degraded', 'writeTeamHours', error, { event: event.name })
    );
  return {
    season,
    rows: rows.length,
    changed: changed.length,
    unpushed,
    recomputeFrom: window.recomputeFrom.toISOString(),
    final: window.final,
    ...(queueLanded && { queueLanded }),
  };
}
