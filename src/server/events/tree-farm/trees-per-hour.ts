import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { REDIS_KEYS, redis } from '~/server/redis/client';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';

const EVENT = TREE_FARM_2026_EVENT;
const START = TREE_FARM_2026_STARTS_AT;
const HOUR_MS = 60 * 60_000;
// Hours the boards job recounts each run, correcting increments lost or counted for a tree that failed.
const RECOUNT_HOURS = 48;
const TTL_S = 60 * 60 * 24 * 60;

/** UTC hour -> trees shipped in it. A cache: the boards job rebuilds it from EventTree. */
export const treesPerHourKey = `${REDIS_KEYS.EVENT.TREE_FARM_BOARDS}:{${EVENT}}:per-hour` as const;

/** "2026-12-09T19": the UTC hour `date` falls in. */
export const hourField = (date: Date) => date.toISOString().slice(0, 13);

const floorHour = (ms: number) => Math.floor(ms / HOUR_MS) * HOUR_MS;
// The end ships every tree left on the line just after it; those count in the event's last hour, so
// the chart ends with the event and its total matches the trees shipped.
const lastHour = (date: Date) => Math.min(date.getTime(), TREE_FARM_2026_ENDS_AT.getTime() - 1);
const chartHour = (date: Date) => hourField(new Date(lastHour(date)));

/** After a tree ships and passes the gate. Never throws: the boards job recounts what this misses. */
export async function countShippedTree(now = new Date()) {
  if (now < START) return;
  try {
    await redis.hIncrBy(treesPerHourKey, chartHour(now), 1);
  } catch (e) {
    logToAxiom({ type: 'error', name: 'tree-farm-per-hour-incr', error: safeError(e) });
  }
}

/**
 * Recounts the last RECOUNT_HOURS from EventTree, or every hour since the start when the start's hour is
 * missing: an increment recreates a lost hash, so the key existing proves nothing. Writes a zero for
 * an hour with none, so an increment for a tree that later failed is undone.
 */
export async function refreshTreesPerHour(now = new Date()) {
  if (now < START) return { skipped: 'before start' };
  const rebuild = (await redis.hGet(treesPerHourKey, hourField(START))) == null;
  const from = rebuild
    ? START
    : new Date(Math.max(START.getTime(), now.getTime() - RECOUNT_HOURS * HOUR_MS));
  const fromHour = new Date(floorHour(from.getTime()));
  const rows = await dbRead.$queryRaw<{ hour: Date; shipped: number }[]>(Prisma.sql`
    SELECT date_trunc('hour', t."shippedAt") AS hour, count(*)::int AS shipped
    FROM "EventTree" t
    WHERE t.event = ${EVENT} AND t.status = 'shipped' AND t."shippedAt" >= ${fromHour}
    GROUP BY 1
  `);
  const fields: Record<string, string> = {};
  for (let at = fromHour.getTime(); at <= lastHour(now); at += HOUR_MS)
    fields[hourField(new Date(at))] = '0';
  for (const { hour, shipped } of rows) {
    const field = chartHour(hour);
    fields[field] = String(Number(fields[field] ?? 0) + shipped);
  }
  await redis.hSet(treesPerHourKey, fields);
  await redis.expire(treesPerHourKey, TTL_S);
  return { rebuilt: rebuild, hours: Object.keys(fields).length };
}

export type TreesPerHour = { hour: string; shipped: number }[];

/** Every UTC hour from the start to now (at most the end), oldest first; a missing hour is 0. */
export async function getTreesPerHour(now = new Date()): Promise<TreesPerHour> {
  const stored = (await redis.hGetAll(treesPerHourKey)) ?? {};
  const out: TreesPerHour = [];
  for (let at = floorHour(START.getTime()); at <= lastHour(now); at += HOUR_MS) {
    const hour = hourField(new Date(at));
    out.push({ hour, shipped: Number(stored[hour] ?? 0) });
  }
  return out;
}
