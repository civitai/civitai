import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

// "ChallengeEntryFee" holds one row per (challenge, image) whose entry fee is fully paid
// (migration 20280111120000_challenge_entry_fee).

/**
 * Records the images whose fee legs are both on the ledger and grows the challenge's prizePool by
 * `poolContribution` for each one not recorded before, in one statement. An image is credited once
 * however many times its fee is re-validated, including a retry after a pool leg committed and the
 * call then threw. Returns how many images were newly recorded.
 */
export async function recordPaidChallengeEntries(
  db: Kysely<DB>,
  {
    challengeId,
    collectionId,
    userId,
    imageIds,
    poolContribution,
  }: {
    challengeId: number;
    collectionId: number;
    userId: number;
    imageIds: number[];
    poolContribution: number;
  }
): Promise<number> {
  if (imageIds.length === 0) return 0;
  const { rows } = await sql<{ newlyPaid: number }>`
    WITH paid AS (
      INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId")
      SELECT ${challengeId}, i, ${collectionId}, ${userId} FROM unnest(${imageIds}::int[]) AS i
      ON CONFLICT ("challengeId", "imageId") DO NOTHING
      RETURNING 1
    ), credited AS (
      UPDATE "Challenge"
      SET "prizePool" = "prizePool" + ${poolContribution}::int * (SELECT count(*) FROM paid)
      WHERE "id" = ${challengeId} AND ${poolContribution}::int > 0 AND EXISTS (SELECT 1 FROM paid)
      RETURNING 1
    )
    -- credited runs though nothing reads it: Postgres executes every data-modifying CTE.
    SELECT count(*)::int AS "newlyPaid" FROM paid
  `.execute(db);
  return rows[0]?.newlyPaid ?? 0;
}

/**
 * Deletes the given contest entries unless their fee is recorded as paid. A save rolling back an
 * entry whose charge failed uses it, so it cannot remove an entry a concurrent save of the same
 * image has paid for. Returns the ids it deleted.
 */
export async function deleteUnpaidContestEntries(
  db: Kysely<DB>,
  where: { ids: number[] } | { collectionId: number; addedById: number; imageIds: number[] }
): Promise<number[]> {
  const match =
    'ids' in where
      ? sql`ci."id" = ANY(${where.ids}::int[])`
      : sql`ci."collectionId" = ${where.collectionId} AND ci."addedById" = ${where.addedById}
          AND ci."imageId" = ANY(${where.imageIds}::int[])`;
  const { rows } = await sql<{ id: number }>`
    DELETE FROM "CollectionItem" ci
    WHERE ${match}
      AND NOT EXISTS (
        SELECT 1 FROM "ChallengeEntryFee" f
        WHERE f."collectionId" = ci."collectionId" AND f."imageId" = ci."imageId"
      )
    RETURNING ci."id"
  `.execute(db);
  return rows.map((r) => r.id);
}
