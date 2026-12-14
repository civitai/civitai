/**
 * The review vector set's daily pass: re-checks every row, finds images the event handler cannot
 * see, purges past retention, deletes queued orchestrator blobs with a read-back, and writes the
 * day's proof.
 */
import { logger } from '@/utils/logger';
import { vectorSyncMetrics } from '../metrics';
import { RETENTION_DAYS, blockedLaneSql, inSetSql, recentSetRulingIdsSql } from './predicate';
import {
  DAY_TABLE,
  KEYS_TABLE,
  TABLE,
  bumpDay,
  purgeExpired,
  reconcile,
  setIds,
  type Counts,
  type Db,
  type TxDb,
} from './set';

const TODAY = `(now() AT TIME ZONE 'UTC')::date`;
const REMOVALS = ['deleted', 'owner-deleted', 'lifted'];
const PAGE = 1000;
/** A never-visible key is read again after this long, in case its copy appeared late. */
const RECHECK_DAYS = 7;

function merge(into: Counts, from: Counts) {
  for (const [k, n] of Object.entries(from)) into[k] = (into[k] ?? 0) + n;
}

/** Re-checks every row and every recent ruling, then purges. Records completion only if all of it ran. */
export async function sweep(db: TxDb): Promise<Counts> {
  const counts: Counts = {};
  for await (const ids of setIds(db, PAGE)) merge(counts, await reconcile(db, ids));
  const swept = REMOVALS.reduce((n, k) => n + (counts[k] ?? 0), 0);

  const { rows } = await db.query<{ id: number }>(
    `SELECT d.id FROM (${recentSetRulingIdsSql}) d
     WHERE NOT EXISTS (SELECT 1 FROM ${TABLE} r WHERE r."imageId" = d.id) ORDER BY d.id`
  );
  const found = rows.map((r) => r.id);
  for (let i = 0; i < found.length; i += PAGE)
    merge(counts, await reconcile(db, found.slice(i, i + PAGE)));

  counts.expired = await purgeExpired(db);
  await bumpDay(db, swept ? { swept } : {});
  await db.query(
    `INSERT INTO ${DAY_TABLE} (day, "sweepCompletedAt") VALUES (${TODAY}, now())
     ON CONFLICT (day) DO UPDATE SET "sweepCompletedAt" = EXCLUDED."sweepCompletedAt"`
  );
  return counts;
}

/** The orchestrator's stored copies, by key. */
export type BlobStore = {
  exists(key: string): Promise<boolean>;
  remove(key: string): Promise<void>;
};

/**
 * Deletes queued blob keys. A key counts as gone only when it was read as present, deleted, then
 * read as absent. A key never read as present stays queued, and is marked never-visible only when
 * a kept key (the control) reads as present in the same run; it is read again a week later.
 */
export async function deleteQueuedBlobs(db: Db, blobs: BlobStore, limit = 1000): Promise<Counts> {
  const counts: Counts = {};
  const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
  const { rows: control } = await db.query<{ orchBlobKey: string }>(
    `SELECT "orchBlobKey" FROM ${TABLE} WHERE "orchBlobKey" IS NOT NULL ORDER BY "embeddedAt" DESC LIMIT 1`
  );
  const controlSeen = control.length ? await blobs.exists(control[0].orchBlobKey) : null;
  if (controlSeen === false) bump('control-missing');
  const { rows } = await db.query<{ key: string }>(
    `SELECT key FROM ${KEYS_TABLE}
     WHERE state = 'pending'
        OR (state = 'never-visible' AND "checkedAt" < now() - interval '${RECHECK_DAYS} days')
     ORDER BY "createdAt" LIMIT $1`,
    [limit]
  );
  for (const { key } of rows) {
    await db.query(`UPDATE ${KEYS_TABLE} SET "checkedAt" = now() WHERE key = $1`, [key]);
    if (!(await blobs.exists(key))) {
      if (controlSeen) {
        await db.query(`UPDATE ${KEYS_TABLE} SET state = 'never-visible' WHERE key = $1`, [key]);
        bump('orch-never-visible');
      }
      continue;
    }
    await blobs.remove(key);
    if (await blobs.exists(key)) {
      bump('orch-unconfirmed');
      continue;
    }
    await db.query(`DELETE FROM ${KEYS_TABLE} WHERE key = $1`, [key]);
    bump('orch-confirmed');
  }
  await bumpDay(db, counts);
  return counts;
}

export type ProofDeps = {
  db: Db;
  /** Why the CDC stream cannot be trusted right now, or null (connectorBlock). */
  cdcBlock: () => Promise<string | null>;
  /** The Image topic's summed high-water offset, or null when it cannot be read. */
  topicOffset: () => Promise<number | null>;
};

type DayRow = {
  counts: Counts;
  lastEventAt: Date | null;
  sweepCompletedAt: Date | null;
  topicOffset: string | null;
};

async function count(db: Db, sql: string): Promise<number> {
  const { rows } = await db.query<{ n: string | number }>(sql);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Writes today's proof. Each assert reads the tables itself, so a pass that silently did nothing
 * fails here. proofAt is set only when every assert holds; the failures are written either way.
 */
export async function writeProof({ db, cdcBlock, topicOffset }: ProofDeps): Promise<string[]> {
  const failures: string[] = [];
  const expired = await count(
    db,
    `SELECT count(*) AS n FROM ${TABLE}
     WHERE COALESCE("embeddedAt", "enqueuedAt") < now() - interval '${RETENTION_DAYS} days'`
  );
  if (expired) failures.push(`${expired} rows past retention`);
  const orphaned = await count(
    db,
    `SELECT count(*) AS n FROM ${TABLE} r
     LEFT JOIN "Image" i ON i.id = r."imageId" LEFT JOIN "User" u ON u.id = i."userId"
     WHERE i.id IS NULL OR u.id IS NULL OR u."deletedAt" IS NOT NULL`
  );
  if (orphaned) failures.push(`${orphaned} rows whose image or owner is gone`);
  const outside = await count(
    db,
    `SELECT count(*) AS n FROM ${TABLE} r JOIN "Image" i ON i.id = r."imageId"
     WHERE NOT ${inSetSql('i')}
        OR r.lane <> (CASE WHEN ${blockedLaneSql('i')} THEN 'blocked' ELSE 'open' END)`
  );
  if (outside) failures.push(`${outside} rows failing the rule or in the wrong lane`);

  const { rows: days } = await db.query<DayRow & { isToday: boolean }>(
    `SELECT counts, "lastEventAt", "sweepCompletedAt", "topicOffset"::text AS "topicOffset",
       day = ${TODAY} AS "isToday"
     FROM ${DAY_TABLE} WHERE day = ${TODAY}
        OR day = (SELECT max(day) FROM ${DAY_TABLE} WHERE day < ${TODAY} AND "topicOffset" IS NOT NULL)`
  );
  const today = days.find((d) => d.isToday);
  const before = days.find((d) => !d.isToday);
  const todayCounts = (today?.counts ?? {}) as Counts;
  if (!today?.sweepCompletedAt) failures.push('no completed sweep today');
  for (const key of ['orch-unconfirmed', 'control-missing', 'unkeyed'])
    if (todayCounts[key]) failures.push(`${todayCounts[key]} ${key}`);

  const block = await cdcBlock();
  if (block) failures.push(`CDC: ${block}`);
  const offset = await topicOffset();
  const previous = before?.topicOffset ?? null;
  if (offset === null) failures.push('the Image topic offset could not be read');
  else if (previous !== null && offset > Number(previous) && !todayCounts.events)
    failures.push('the Image topic had traffic and no event was consumed');

  const { rows: keys } = await db.query<{ state: string; n: string; old: string }>(
    `SELECT state, count(*) AS n,
       count(*) FILTER (WHERE "createdAt" < now() - interval '7 days') AS old
     FROM ${KEYS_TABLE} GROUP BY state`
  );
  const snapshot: Counts = { 'orch-pending': 0, 'orch-pending-over-7d': 0 };
  for (const k of keys) {
    snapshot[`orch-${k.state}`] = Number(k.n);
    if (k.state === 'pending') snapshot['orch-pending-over-7d'] = Number(k.old);
  }
  snapshot['set-rows'] = await count(db, `SELECT count(*) AS n FROM ${TABLE}`);

  await db.query(
    `INSERT INTO ${DAY_TABLE} (day, counts, "topicOffset", "proofFailures", "proofAt")
     VALUES (${TODAY}, $1::jsonb, $2, $3::text[], CASE WHEN cardinality($3::text[]) = 0 THEN now() END)
     ON CONFLICT (day) DO UPDATE SET counts = ${DAY_TABLE}.counts || EXCLUDED.counts,
       "topicOffset" = EXCLUDED."topicOffset", "proofFailures" = EXCLUDED."proofFailures",
       "proofAt" = COALESCE(EXCLUDED."proofAt", ${DAY_TABLE}."proofAt")`,
    [JSON.stringify(snapshot), offset, failures]
  );
  if (failures.length) logger.error({ failures }, 'review-set: proof failed');
  return failures;
}

/** Sets the gauges from the tables, so a restart reports the last real times, not zero. */
export async function refreshGauges(db: Db) {
  const { rows } = await db.query<{
    proofAt: Date | null;
    sweepAt: Date | null;
    eventAt: Date | null;
    oldestKey: Date | null;
    failures: number | null;
  }>(
    `SELECT (SELECT max("proofAt") FROM ${DAY_TABLE}) AS "proofAt",
       (SELECT max("sweepCompletedAt") FROM ${DAY_TABLE}) AS "sweepAt",
       (SELECT max("lastEventAt") FROM ${DAY_TABLE}) AS "eventAt",
       (SELECT min("createdAt") FROM ${KEYS_TABLE} WHERE state = 'pending') AS "oldestKey",
       (SELECT cardinality("proofFailures") FROM ${DAY_TABLE} ORDER BY day DESC LIMIT 1) AS failures`
  );
  const row = rows[0];
  const seconds = (d: Date | null) => (d ? new Date(d).getTime() / 1000 : 0);
  const g = vectorSyncMetrics.reviewSet;
  g.proofTime.set(seconds(row.proofAt));
  g.sweepTime.set(seconds(row.sweepAt));
  g.lastEventTime.set(seconds(row.eventAt));
  g.oldestPendingKeyAge.set(row.oldestKey ? Date.now() / 1000 - seconds(row.oldestKey) : 0);
  g.proofFailures.set(row.failures ?? 0);
}
