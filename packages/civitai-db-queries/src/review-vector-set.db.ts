import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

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
        VALUES ((now() AT TIME ZONE 'UTC')::date, jsonb_build_object('owner-deleted', ${removed.length}::int))
        ON CONFLICT (day) DO UPDATE SET counts = "ReviewVectorDay".counts || jsonb_build_object(
          'owner-deleted',
          COALESCE(("ReviewVectorDay".counts->>'owner-deleted')::bigint, 0) + ${removed.length}::int
        )
      `.execute(tx);
    return removed.length;
  });
}
