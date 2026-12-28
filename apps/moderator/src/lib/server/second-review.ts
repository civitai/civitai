import type { Kysely } from 'kysely';
import { sql } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { MINOR_REVIEW_QUEUE, SECOND_REVIEW_KEY } from '@civitai/shared/minor-review-activity';
import { logAxiomError } from './axiom';

/**
 * Images in the minor queue marked "Second reviewer only". The main app's `image-review-hold` route
 * writes the marks to one `KeyValue` row, as `{ "<image id>": true }`.
 */

/** Every marked id, for `IN` / `NOT IN` inside the queue's own statement, so a mark written with its
 *  hold is seen with it. */
export const secondReviewIdsSql = sql`(SELECT jsonb_object_keys(kv.value)::int FROM "KeyValue" kv WHERE kv.key = ${SECOND_REVIEW_KEY})`;

/** Which of `imageIds` are marked and still in the minor queue; `null` when the marks can't be read,
 *  which a caller must never treat as "none are". */
export async function secondReviewMarks(
  db: Kysely<DB>,
  imageIds: number[]
): Promise<Set<number> | null> {
  try {
    const { rows } = await sql<{ type: string; ids: number[] }>`
      SELECT jsonb_typeof(kv.value) AS type, ARRAY(
        SELECT i.id FROM "Image" i
        WHERE i.id = ANY(${imageIds}::int[]) AND i."needsReview" = ${MINOR_REVIEW_QUEUE}
          AND kv.value ? i.id::text
      ) AS ids
      FROM "KeyValue" kv WHERE kv.key = ${SECOND_REVIEW_KEY}`.execute(db);
    const row = rows[0];
    if (!row) return new Set();
    if (row.type !== 'object') throw new Error(`${SECOND_REVIEW_KEY} holds a JSON ${row.type}`);
    return new Set(row.ids);
  } catch (error) {
    void logAxiomError(error, { name: 'second-review-marks' });
    return null;
  }
}

/** Why a bulk action on `imageIds` is refused, or `null` when it may run. */
export async function secondReviewBulkRefusal(
  db: Kysely<DB>,
  imageIds: number[]
): Promise<string | null> {
  if (!imageIds.length) return null;
  const marks = await secondReviewMarks(db, imageIds);
  if (!marks) return 'Could not read which images need a second reviewer, so nothing was changed.';
  if (!marks.size) return null;
  return `Second reviewer only: ${[...marks].join(
    ', '
  )}. Decide each on its own card. Nothing was changed.`;
}
