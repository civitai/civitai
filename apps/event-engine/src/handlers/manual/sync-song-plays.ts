import { createManualHandler } from '@/handlers/base';
import { logger } from '@/utils/logger';
import { config } from '@/config';
import type { MetricEventRow } from '@/services/secondary-metric-tee';
import type { HandlerContext } from '@/types/handlers';

/**
 * Song plays are written by the app's tracker to the raw `entityMetricEvents` table, which no
 * rollup reads. This copies them into the metric events table and repairs the sealed daily
 * history, so play counts and Rising work like every other metric.
 */

const RAW_TABLE = 'entityMetricEvents';
const HISTORY_TABLE = 'entityMetricDailyAgg_history_v2';
const DIRTY_TABLE = 'entityMetricDirty_v3';
const EXCLUDED_USERS = 'SELECT userId FROM metricExcludedUsers FINAL WHERE active = 1';

/** The first recorded play; the first run copies everything since. */
export const FIRST_PLAY_AT = new Date('2026-12-01T00:00:00Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Tracker rows are inserted asynchronously and retried, so they can land well after createdAt. */
const LOOKBACK_MS = 3 * 60 * MINUTE;
const OVERLAP_MS = 10 * MINUTE;
const SETTLE_MS = 2 * MINUTE;
export const MAX_SPAN_MS = 31 * DAY;
/** How far back the sealed history is reconciled. */
const HISTORY_DAYS = 31;

/** A ClickHouse DateTime literal in UTC, built only from a Date this handler computed. */
function chTime(d: Date): string {
  return `toDateTime('${d.toISOString().slice(0, 19).replace('T', ' ')}', 'UTC')`;
}

export async function resolveWindow(
  ch: HandlerContext['ch'],
  now: Date
): Promise<{ from: Date; to: Date }> {
  // `max()` of no rows is 1970-01-01, not NULL, so "none" has to come from count().
  const [state] = await ch.query<{ n: number | string; latest: number | string }>(`
    SELECT count() AS n, toUnixTimestamp(max(createdAt)) AS latest
    FROM ${config.clickhouse.metricEventsTable}
    WHERE entityType = 'Image' AND metricType = 'Play'
      AND createdAt >= ${chTime(new Date(now.getTime() - MAX_SPAN_MS - DAY))}
  `);
  const nowMs = now.getTime();
  const fromMs =
    Number(state?.n ?? 0) > 0
      ? Math.min(Number(state.latest) * 1000 - OVERLAP_MS, nowMs - LOOKBACK_MS)
      : Math.max(FIRST_PLAY_AT.getTime(), nowMs - MAX_SPAN_MS);
  const toMs = Math.min(nowMs - SETTLE_MS, fromMs + MAX_SPAN_MS);
  return { from: new Date(fromMs), to: new Date(toMs) };
}

type PlayRow = { entityId: number | string; userId: number | string; ts: number | string };

/** Raw plays in the window that the metric events table does not have yet. */
function newPlaysQuery(from: Date, to: Date): string {
  const window = `createdAt >= ${chTime(from)} AND createdAt < ${chTime(to)}`;
  // Logged-out plays carry userId 0, which the engine treats as "no user"; -1 keeps them.
  return `
    SELECT entityId, userId, toUnixTimestamp(createdAt) AS ts
    FROM (
      SELECT entityId, if(userId = 0, -1, userId) AS userId, toDateTime(createdAt) AS createdAt
      FROM ${RAW_TABLE}
      WHERE entityType = 'Image' AND metricType = 'Play' AND ${window}
      GROUP BY entityId, userId, createdAt
    )
    WHERE (entityId, userId, createdAt) NOT IN (
      SELECT entityId, userId, createdAt
      FROM ${config.clickhouse.metricEventsTable}
      WHERE entityType = 'Image' AND metricType = 'Play' AND ${window}
    )
  `;
}

/**
 * Days already sealed (older than yesterday) whose Play total in the metric events table differs
 * from the sealed history: plays copied after the 01:00 seal, or a history write that failed on an
 * earlier run. Totals follow the seal's rules exactly.
 */
function staleHistoryQuery(): string {
  return `
  SELECT m.entityId AS entityId, toString(m.day) AS day, m.total AS total
  FROM (
    SELECT entityId, toDate(createdAt) AS day, sum(latestValue) AS total
    FROM (
      SELECT entityId, userId, createdAt, argMax(metricValue, version) AS latestValue
      FROM ${config.clickhouse.metricEventsTable}
      WHERE entityType = 'Image' AND metricType = 'Play'
        AND createdAt >= toDateTime(today() - ${HISTORY_DAYS}) AND createdAt < toDateTime(today() - 1)
        AND userId NOT IN (${EXCLUDED_USERS})
      GROUP BY entityId, userId, createdAt
    )
    GROUP BY entityId, day
  ) AS m
  LEFT JOIN (
    SELECT entityId, day, argMax(total, sealedAt) AS total
    FROM ${HISTORY_TABLE}
    WHERE entityType = 'Image' AND metricType = 'Play'
      AND day >= today() - ${HISTORY_DAYS} AND day < today() - 1
    GROUP BY entityId, day
  ) AS h ON m.entityId = h.entityId AND m.day = h.day
  WHERE h.total != m.total
`;
}

export const syncSongPlays = createManualHandler<Record<string, never>>({
  events: ['sync-song-plays'],
  // Errors are logged, never thrown: a thrown ClickHouse error is redelivered forever on the
  // consumer every manual event shares, and the next run re-derives its window anyway.
  processor: async ({ ch, actions, teeMetricRows }) => {
    try {
      const { from, to } = await resolveWindow(ch, new Date());
      if (to > from) {
        const plays = await ch.query<PlayRow>(newPlaysQuery(from, to));
        if (plays.length) {
          const updates = plays.map((p) => ({
            entityType: 'Image',
            entityId: Number(p.entityId),
            userId: Number(p.userId),
            metricType: 'Play',
            metricValue: 1,
          }));
          const rows: MetricEventRow[] = updates.map((u, i) => ({
            ...u,
            createdAt: new Date(Number(plays[i].ts) * 1000),
          }));
          await ch.insert(config.clickhouse.metricEventsTable, rows);
          teeMetricRows?.(rows);
          // The cards read the metric cache, which only refreshes an hour after its populate.
          // An array bumps cached hashes only, skipping excluded users, and sends no live signal.
          await actions.incMetricCache(updates);
        }
        logger.info({ from, to, inserted: plays.length }, 'sync-song-plays: copied new plays');
      }

      const stale = await ch.query<{
        entityId: number | string;
        day: string;
        total: number | string;
      }>(staleHistoryQuery());
      if (stale.length) {
        await ch.insert(
          HISTORY_TABLE,
          stale.map((s) => ({
            entityType: 'Image',
            entityId: Number(s.entityId),
            metricType: 'Play',
            day: s.day,
            total: Number(s.total),
          }))
        );
        // The all-time total is recomputed only for entities in the dirty queue, which inserts into
        // the metric events table fill; a history-only change has to enqueue them itself.
        const entityIds = [...new Set(stale.map((s) => Number(s.entityId)))];
        await ch.insert(
          DIRTY_TABLE,
          entityIds.map((entityId) => ({ entityType: 'Image', entityId, metricType: 'Play' }))
        );
        logger.info({ days: stale.length }, 'sync-song-plays: repaired sealed history');
      }
    } catch (err) {
      logger.error({ err }, 'sync-song-plays failed; the next run retries the same window');
    }
  },
  debug: () => ({
    sample: () => ({
      date: new Date(),
      event: 'sync-song-plays',
      data: JSON.stringify({}),
    }),
  }),
  metrics: {
    Image: ['Play'],
  },
});
