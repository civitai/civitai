import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

// "ChallengeEntryFee" holds one row per (challenge, image) whose entry fee is fully paid
// (migration 20280111120000_challenge_entry_fee).

/**
 * Records the images whose fee legs are both on the ledger and grows the challenge's prizePool by
 * `poolContribution` for each image of `creditImageIds` not recorded before, in one statement. An
 * image is credited at most once however many times its fee is re-validated. Images outside
 * `creditImageIds` are recorded without a credit (their pool leg was credited elsewhere). Returns
 * how many images were newly recorded.
 */
export async function recordPaidChallengeEntries(
  db: Kysely<DB>,
  {
    challengeId,
    collectionId,
    userId,
    imageIds,
    creditImageIds,
    poolContribution,
  }: {
    challengeId: number;
    collectionId: number;
    userId: number;
    imageIds: number[];
    creditImageIds: number[];
    poolContribution: number;
  }
): Promise<number> {
  if (imageIds.length === 0) return 0;
  return db.transaction().execute(async (trx) => {
    await lockContestEntries(
      trx,
      imageIds.map((imageId) => ({ collectionId, imageId }))
    );
    const { rows } = await sql<{ newlyPaid: number }>`
    WITH paid AS (
      INSERT INTO "ChallengeEntryFee" ("challengeId", "imageId", "collectionId", "userId")
      SELECT ${challengeId}, i, ${collectionId}, ${userId} FROM unnest(${imageIds}::int[]) AS i
      ON CONFLICT ("challengeId", "imageId") DO NOTHING
      RETURNING "imageId"
    ), credit AS (
      SELECT count(*) AS n FROM paid WHERE "imageId" = ANY(${creditImageIds}::int[])
    ), credited AS (
      UPDATE "Challenge"
      SET "prizePool" = "prizePool" + ${poolContribution}::int * (SELECT n FROM credit)
      WHERE "id" = ${challengeId} AND ${poolContribution}::int > 0 AND (SELECT n FROM credit) > 0
      RETURNING 1
    )
    -- credited runs though nothing reads it: Postgres executes every data-modifying CTE.
    SELECT count(*)::int AS "newlyPaid" FROM paid
  `.execute(trx);
    return rows[0]?.newlyPaid ?? 0;
  });
}

/**
 * Serializes the paid record and the rollback of one contest entry. Each takes this lock and then
 * runs its write as a new statement, so under READ COMMITTED a rollback's NOT EXISTS sees a paid
 * record committed while it waited, and a save's re-check after recording sees a rollback that
 * committed first. Sorted so two callers locking overlapping sets cannot deadlock.
 */
async function lockContestEntries(
  trx: Transaction<DB>,
  entries: { collectionId: number; imageId: number }[]
) {
  if (entries.length === 0) return;
  await sql`
    SELECT pg_advisory_xact_lock(k) FROM (
      SELECT DISTINCT hashtextextended('challenge-entry:' || c || ':' || i, 0) AS k
      FROM unnest(${entries.map((e) => e.collectionId)}::int[], ${entries.map(
    (e) => e.imageId
  )}::int[]) AS t(c, i)
      ORDER BY k
    ) keys
  `.execute(trx);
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
  return db.transaction().execute(async (trx) => {
    const entries =
      'ids' in where
        ? (
            await sql<{ collectionId: number; imageId: number }>`
              SELECT "collectionId", "imageId" FROM "CollectionItem"
              WHERE "id" = ANY(${where.ids}::int[]) AND "imageId" IS NOT NULL
            `.execute(trx)
          ).rows
        : where.imageIds.map((imageId) => ({ collectionId: where.collectionId, imageId }));
    await lockContestEntries(trx, entries);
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
    `.execute(trx);
    return rows.map((r) => r.id);
  });
}
