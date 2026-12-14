/**
 * Writes to the review vector set's tables. Every add and lane change goes through `reconcile`, which
 * re-reads the rule for the ids it is given. Rows also leave through `purgeExpired` here and
 * `removeOwnerReviewVectors` in @civitai/db-queries.
 */
import type { Pool } from 'pg';
import {
  RETENTION_DAYS,
  blockedLaneSql,
  inSetSql,
  ownerActiveSql,
  rulingRecentSql,
} from './predicate';

export type Db = {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
};
export type TxDb = Db & { tx<T>(fn: (db: Db) => Promise<T>): Promise<T> };

/** A pg pool as a TxDb: each `tx` runs on one client between BEGIN and COMMIT. */
export function poolDb(pool: Pool): TxDb {
  return {
    query: (sql, params) => pool.query(sql, params) as never,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: (sql, params) => client.query(sql, params) as never });
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

export type Counts = Record<string, number>;
export type Lane = 'open' | 'blocked';

export const TABLE = '"ReviewVector"';
export const KEYS_TABLE = '"ReviewVectorBlobDeletion"';
export const DAY_TABLE = '"ReviewVectorDay"';
const TODAY = `(now() AT TIME ZONE 'UTC')::date`;

function add(counts: Counts, key: string, n = 1) {
  counts[key] = (counts[key] ?? 0) + n;
}

/** Queues orchestrator blob keys for deletion; a key already queued keeps its first time. */
export async function queueBlobDeletes(db: Db, keys: Array<string | null>) {
  const real = keys.filter((k): k is string => !!k);
  if (!real.length) return;
  await db.query(
    `INSERT INTO ${KEYS_TABLE} (key) SELECT unnest($1::text[]) ON CONFLICT (key) DO NOTHING`,
    [real]
  );
}

/** Adds `counts` to today's row, and moves its last event time forward. */
export async function bumpDay(db: Db, counts: Counts, lastEventAt?: Date) {
  if (!Object.keys(counts).length && !lastEventAt) return;
  await db.query(
    `INSERT INTO ${DAY_TABLE} (day, counts, "lastEventAt") VALUES (${TODAY}, $1::jsonb, $2)
     ON CONFLICT (day) DO UPDATE SET
       counts = (SELECT COALESCE(jsonb_object_agg(k,
           COALESCE((${DAY_TABLE}.counts->>k)::bigint, 0) + COALESCE((EXCLUDED.counts->>k)::bigint, 0)
         ), '{}'::jsonb)
         FROM jsonb_object_keys(${DAY_TABLE}.counts || EXCLUDED.counts) AS k),
       "lastEventAt" = GREATEST(${DAY_TABLE}."lastEventAt", EXCLUDED."lastEventAt")`,
    [JSON.stringify(counts), lastEventAt ?? null]
  );
}

type Evaluated = {
  id: number;
  userId: number | null;
  removal: 'deleted' | 'owner-deleted' | 'lifted' | null;
  lane: Lane;
  recent: boolean;
};

/**
 * Brings the rows for `ids` in line with the rule: adds, moves lanes and removes. A row leaving
 * the set, or leaving the open lane, gives up its vector and queues its blob key for deletion.
 * Returns what changed, by outcome.
 */
export async function reconcile(db: TxDb, ids: number[]): Promise<Counts> {
  const counts: Counts = {};
  if (!ids.length) return counts;
  await db.tx(async (tx) => {
    const { rows: current } = await tx.query<{
      imageId: number;
      lane: Lane;
      orchBlobKey: string | null;
    }>(
      `SELECT "imageId", lane, "orchBlobKey" FROM ${TABLE} WHERE "imageId" = ANY($1::int[])
       ORDER BY "imageId" FOR UPDATE`,
      [ids]
    );
    const have = new Map(current.map((r) => [r.imageId, r]));
    const { rows } = await tx.query<Evaluated>(
      `SELECT x.id, i."userId",
         CASE WHEN i.id IS NULL THEN 'deleted'
              WHEN NOT ${ownerActiveSql('i')} THEN 'owner-deleted'
              WHEN NOT ${inSetSql('i')} THEN 'lifted' END AS removal,
         CASE WHEN ${blockedLaneSql('i')} THEN 'blocked' ELSE 'open' END AS lane,
         ${rulingRecentSql('i')} AS recent
       FROM unnest($1::int[]) AS x(id) LEFT JOIN "Image" i ON i.id = x.id`,
      [ids]
    );
    const removed: number[] = [];
    const toBlocked: number[] = [];
    const toOpen: number[] = [];
    const added: Array<{ id: number; userId: number; lane: Lane }> = [];
    const keys: Array<string | null> = [];
    for (const row of rows) {
      const existing = have.get(row.id);
      if (row.removal) {
        if (!existing) continue;
        removed.push(row.id);
        keys.push(existing.orchBlobKey);
        add(counts, row.removal);
      } else if (!existing) {
        // A row past retention is not brought back by a later event on its image.
        if (!row.recent || row.userId === null) continue;
        added.push({ id: row.id, userId: row.userId, lane: row.lane });
        add(counts, 'added');
      } else if (existing.lane !== row.lane) {
        if (row.lane === 'blocked') {
          toBlocked.push(row.id);
          keys.push(existing.orchBlobKey);
          add(counts, 'open-to-blocked');
        } else {
          toOpen.push(row.id);
          add(counts, 'blocked-to-open');
        }
      }
    }
    if (removed.length)
      await tx.query(`DELETE FROM ${TABLE} WHERE "imageId" = ANY($1::int[])`, [removed]);
    if (toBlocked.length)
      await tx.query(
        `UPDATE ${TABLE} SET lane = 'blocked', vector = NULL, "embeddedAt" = NULL, "expiresAt" = NULL,
           "orchBlobKey" = NULL WHERE "imageId" = ANY($1::int[])`,
        [toBlocked]
      );
    if (toOpen.length)
      await tx.query(
        `UPDATE ${TABLE} SET lane = 'open', vector = NULL WHERE "imageId" = ANY($1::int[])`,
        [toOpen]
      );
    if (added.length)
      await tx.query(
        `INSERT INTO ${TABLE} ("imageId", "userId", lane)
         SELECT * FROM unnest($1::int[], $2::int[], $3::text[]) ON CONFLICT ("imageId") DO NOTHING`,
        [added.map((a) => a.id), added.map((a) => a.userId), added.map((a) => a.lane)]
      );
    await queueBlobDeletes(tx, keys);
    await bumpDay(tx, counts);
  });
  return counts;
}

/** Deletes rows older than the retention window (embedded rows by their embed time). */
export async function purgeExpired(db: TxDb): Promise<number> {
  return db.tx(async (tx) => {
    const { rows } = await tx.query<{ orchBlobKey: string | null }>(
      `DELETE FROM ${TABLE}
       WHERE COALESCE("embeddedAt", "enqueuedAt") < now() - interval '${RETENTION_DAYS} days'
       RETURNING "orchBlobKey"`
    );
    await queueBlobDeletes(
      tx,
      rows.map((r) => r.orchBlobKey)
    );
    if (rows.length) await bumpDay(tx, { expired: rows.length });
    return rows.length;
  });
}

/** The ids of every row, in pages of `size`. */
export async function* setIds(db: Db, size = 1000): AsyncGenerator<number[]> {
  let after = 0;
  for (;;) {
    const { rows } = await db.query<{ imageId: number }>(
      `SELECT "imageId" FROM ${TABLE} WHERE "imageId" > $1 ORDER BY "imageId" LIMIT $2`,
      [after, size]
    );
    if (!rows.length) return;
    yield rows.map((r) => r.imageId);
    after = rows[rows.length - 1].imageId;
  }
}
