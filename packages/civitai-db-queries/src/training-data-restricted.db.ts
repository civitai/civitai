import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { csamQueueHeldText, MINOR_UNPUBLISH_REASONS } from '@civitai/shared/held-url';
import { moderatorWithheldSql } from '@civitai/shared/retracted-media-tier';

export const TRAINING_DATA_CHECK_TIMEOUT_MS = 3_000;

const reasons = MINOR_UNPUBLISH_REASONS.map((r) => `'${r}'`).join(', ');

/**
 * Whether a version's training data (the dataset and its captions) is withheld from a moderator
 * without the CSAM review grant. Pass the primary, so a mark the replica has not seen still counts.
 * Anything but a clean `false` (no such version, NULL, error, timeout) reads as restricted; `onError`
 * hears the error.
 */
export async function isTrainingDataRestricted(
  db: Kysely<DB>,
  versionId: number,
  onError?: (e: unknown) => void
): Promise<boolean> {
  try {
    const row = await db.transaction().execute(async (trx) => {
      await sql.raw(`SET LOCAL statement_timeout = ${TRAINING_DATA_CHECK_TIMEOUT_MS}`).execute(trx);
      const { rows } = await sql<{ restricted: boolean | null }>`
        WITH v AS (
          SELECT mv.id, mv.meta AS vmeta, m.id AS "modelId", m."userId" AS owner, m.meta AS mmeta
          FROM "ModelVersion" mv JOIN "Model" m ON m.id = mv."modelId"
          WHERE mv.id = ${versionId}
        )
        SELECT (
          COALESCE(v.vmeta ->> 'unpublishedReason', '') IN (${sql.raw(reasons)})
          OR COALESCE(v.mmeta ->> 'unpublishedReason', '') IN (${sql.raw(reasons)})
          OR ${sql.raw(csamQueueHeldText('Model', 'v."modelId"'))}
          OR EXISTS (SELECT 1 FROM "CsamReport" r
            WHERE r.type = 'TrainingData'
              AND (r.details -> 'modelVersionIds' @> to_jsonb(v.id)
                OR r.details -> 'modelVersionIds' @> to_jsonb(v.id::text)))
          OR EXISTS (SELECT 1 FROM "CsamReport" r
            WHERE r."userId" = v.owner AND r.type = 'TrainingData'
              AND NOT CASE WHEN jsonb_typeof(r.details -> 'modelVersionIds') = 'array'
                THEN jsonb_array_length(r.details -> 'modelVersionIds') > 0 ELSE false END)
          OR EXISTS (SELECT 1 FROM "Post" p JOIN "Image" i ON i."postId" = p.id
            WHERE p."modelVersionId" = v.id AND p."userId" = v.owner
              AND ${sql.raw(moderatorWithheldSql('i', { csamReview: false }))})
        ) AS restricted
        FROM v
      `.execute(trx);
      return rows[0];
    });
    return row?.restricted !== false;
  } catch (e) {
    onError?.(e);
    return true;
  }
}
