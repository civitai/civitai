import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

/** Days a review vector set row is kept. Restates RETENTION_DAYS in event-engine's review-set/predicate.ts. */
export const REVIEW_VECTOR_RETENTION_DAYS = 90;

/** Queues the removed rows' orchestrator blob keys for deletion, and counts them in today's row. */
async function settleRemoved(
  tx: Transaction<DB>,
  removed: Array<{ orchBlobKey: string | null }>,
  count: 'owner-deleted' | 'expired'
) {
  const keys = removed.map((r) => r.orchBlobKey).filter((k): k is string => !!k);
  if (keys.length)
    await tx
      .insertInto('ReviewVectorBlobDeletion')
      .values(keys.map((key) => ({ key })))
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
  if (removed.length)
    await sql`
      INSERT INTO "ReviewVectorDay" (day, counts)
      VALUES ((now() AT TIME ZONE 'UTC')::date, jsonb_build_object(${count}::text, ${removed.length}::int))
      ON CONFLICT (day) DO UPDATE SET counts = "ReviewVectorDay".counts || jsonb_build_object(
        ${count}::text,
        COALESCE(("ReviewVectorDay".counts->>${count}::text)::bigint, 0) + ${removed.length}::int
      )
    `.execute(tx);
}

/**
 * Removes every review vector set row (event-engine's review-set) of an account's images, queues
 * their orchestrator blob keys for deletion, and counts them in today's row. Returns the rows removed.
 */
export async function removeOwnerReviewVectors(db: Kysely<DB>, userId: number): Promise<number> {
  return db.transaction().execute(async (tx) => {
    const removed = await tx
      .deleteFrom('ReviewVector')
      .where('userId', '=', userId)
      .returning('orchBlobKey')
      .execute();
    await settleRemoved(tx, removed, 'owner-deleted');
    return removed.length;
  });
}

/**
 * Removes rows past retention and rows whose owner's account is deleted or gone, whether or not the
 * review-set process runs. Returns null while the table does not exist.
 */
export async function purgeReviewVectors(
  db: Kysely<DB>,
  batch = 5000
): Promise<{ expired: number; ownerDeleted: number } | null> {
  const { rows } = await sql<{ t: string | null }>`
    SELECT to_regclass('"ReviewVector"')::text AS t
  `.execute(db);
  if (!rows[0]?.t) return null;
  const total = { expired: 0, ownerDeleted: 0 };
  // Batches keep each transaction's locks and its blob-key insert (one bind parameter per key) bounded.
  for (;;) {
    const done = await purgeBatch(db, batch);
    total.expired += done.expired;
    total.ownerDeleted += done.ownerDeleted;
    if (done.expired + done.ownerDeleted < batch) return total;
  }
}

function purgeBatch(db: Kysely<DB>, batch: number) {
  return db.transaction().execute(async (tx) => {
    // One statement locking in "imageId" order, as event-engine's reconcile does, so the two cannot
    // deadlock. A row both expired and owner-deleted counts as expired.
    const { rows: removed } = await sql<{ orchBlobKey: string | null; expired: boolean }>`
      WITH doomed AS (
        SELECT "imageId",
          COALESCE("embeddedAt", "enqueuedAt") < now() - make_interval(days => ${REVIEW_VECTOR_RETENTION_DAYS}) AS expired
        FROM "ReviewVector" rv
        WHERE COALESCE("embeddedAt", "enqueuedAt") < now() - make_interval(days => ${REVIEW_VECTOR_RETENTION_DAYS})
          OR NOT EXISTS (SELECT 1 FROM "User" u WHERE u.id = rv."userId" AND u."deletedAt" IS NULL)
        ORDER BY "imageId"
        LIMIT ${batch}
        FOR UPDATE
      )
      DELETE FROM "ReviewVector" r USING doomed d
      WHERE r."imageId" = d."imageId"
      RETURNING r."orchBlobKey", d.expired
    `.execute(tx);
    const expired = removed.filter((r) => r.expired);
    const ownerDeleted = removed.filter((r) => !r.expired);
    await settleRemoved(tx, expired, 'expired');
    await settleRemoved(tx, ownerDeleted, 'owner-deleted');
    return { expired: expired.length, ownerDeleted: ownerDeleted.length };
  });
}
