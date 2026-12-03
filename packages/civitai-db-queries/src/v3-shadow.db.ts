import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

// The label store routines V3 shadow producers write and delete through, from the hand-applied migration
// `20280103120000_label_store_v3_shadow`. label_store is outside Prisma, so these are raw SQL.

/** The ClickHouse table every V3 prediction is mirrored to (src/server/clickhouse/migrations/2026-12-04-v3-shadow-predictions.sql). */
export const V3_CLICKHOUSE_TABLE = 'v3ShadowPredictions';

/** At most this many rows per delete call, as the routines enforce. */
export const V3_DELETE_BATCH = 5000;

/** The subject types V3 writes, and so the ones the sweep reads erasures of. */
export const V3_SUBJECT_TYPES = [
  'image',
  'training_entry',
  'model_text',
  'article_text',
  'bounty_text',
  'challenge_text',
  'crucible_text',
  'collection_text',
  'storyline_text',
  'comic_text',
  'model3d_text',
] as const;
export type V3SubjectType = (typeof V3_SUBJECT_TYPES)[number];

// Signatures, not calls: the routine names and argument types `to_regprocedure` looks up.
const V3_ROUTINES = [
  'delete_predictions(text, integer)',
  'delete_v3_predictions(bigint[])',
  'delete_v3_subject_predictions(text, text[])',
  'v3_allowed(integer)',
  'v3_allowed_owner(integer)',
  'v3_subject_allowed(text, text)',
];
const PRODUCER_ROUTINES = ['v3_subject_allowed(text, text)', 'submit_predictions(jsonb)'];

/** Whether the migration is applied. The sweep does nothing until it is. */
export async function v3StoreApplied(db: Kysely<DB>) {
  const { rows } = await sql<{ ready: boolean }>`
    SELECT bool_and(to_regprocedure('label_store.' || sig) IS NOT NULL) AS ready
    FROM unnest(${V3_ROUTINES}::text[]) sig
  `.execute(db);
  return rows[0]?.ready === true;
}

/** Whether the migration is applied and this connection may run what a producer writes through. */
export async function v3ProducerCanWrite(db: Kysely<DB>) {
  if (!(await v3StoreApplied(db))) return false;
  const { rows } = await sql<{ ready: boolean }>`
    SELECT bool_and(has_function_privilege(to_regprocedure('label_store.' || sig), 'EXECUTE')) AS ready
    FROM unnest(${PRODUCER_ROUTINES}::text[]) sig
  `.execute(db);
  return rows[0]?.ready === true;
}

export async function v3SubjectAllowed(db: Kysely<DB>, subjectType: string, subjectId: string) {
  const { rows } = await sql<{ ok: boolean }>`
    SELECT label_store.v3_subject_allowed(${subjectType}, ${subjectId}) AS ok
  `.execute(db);
  return rows[0]?.ok === true;
}

export type V3Prediction = {
  subjectType: V3SubjectType;
  subjectId: string;
  contentHash: string;
  question: string;
  value: string;
  modelRef: string;
  sourceRef: string;
  predictedAt: Date;
  confidence: number;
  scores: Record<string, number>;
  detail?: Record<string, unknown>;
};

/**
 * Records one prediction through `submit_predictions`, only while the subject is allowed. 'refused' = the
 * allow-list said no and nothing was written.
 */
export async function submitV3Prediction(db: Kysely<DB>, p: V3Prediction) {
  const item = JSON.stringify({ ...p, predictedAt: p.predictedAt.toISOString() });
  const { rows } = await sql<{
    status: 'recorded' | 'duplicate' | 'rejected';
    error: string | null;
  }>`
    SELECT s.status, s.error FROM label_store.submit_predictions(
      CASE WHEN label_store.v3_subject_allowed(${p.subjectType}, ${p.subjectId})
        THEN jsonb_build_array(${item}::jsonb) ELSE '[]'::jsonb END
    ) s
  `.execute(db);
  return rows[0] ?? { status: 'refused' as const, error: null };
}

/** Deletes V3 predictions on these subjects, at most V3_DELETE_BATCH per call; loop until it returns 0. */
export async function deleteV3SubjectBatch(
  db: Kysely<DB>,
  subjectType: string,
  subjectIds: string[]
) {
  const { rows } = await sql<{ n: number }>`
    SELECT label_store.delete_v3_subject_predictions(${subjectType}, ${subjectIds}::text[]) AS n
  `.execute(db);
  return rows[0].n;
}

/** One page of subjects holding V3 predictions, after `afterId`, with whether each is still allowed. */
export async function v3SubjectPage(db: Kysely<DB>, afterId: string, limit = V3_DELETE_BATCH) {
  const { rows } = await sql<{
    id: string;
    subjectType: string;
    subjectId: string;
    allowed: boolean;
  }>`
    SELECT s."id"::text AS "id", s."subjectType", s."subjectId",
      label_store.v3_subject_allowed(s."subjectType", s."subjectId") AS allowed
    FROM label_store.subject s
    WHERE s."id" IN (
      SELECT DISTINCT p."subjectId" FROM label_store.prediction p
      WHERE p."question" LIKE 'v3.%' AND p."subjectId" > ${afterId}::bigint
      ORDER BY 1 LIMIT ${limit}::int
    )
    ORDER BY s."id"
  `.execute(db);
  return rows;
}

/** Deletes one batch of V3 predictions made before `before`. Returns how many. */
export async function deleteExpiredV3Batch(db: Kysely<DB>, before: Date) {
  const { rows } = await sql<{ n: number }>`
    SELECT label_store.delete_v3_predictions(ARRAY(
      SELECT p."id" FROM label_store.prediction p
      WHERE p."question" LIKE 'v3.%' AND p."predictedAt" < ${before}
      LIMIT ${V3_DELETE_BATCH}::int
    )) AS n
  `.execute(db);
  return rows[0].n;
}

/** One page of V3-type subjects erased since `since`, after the (subjectType, subjectId) key. */
export async function erasedV3SubjectPage(
  db: Kysely<DB>,
  since: Date,
  after: { subjectType: string; subjectId: string }
) {
  const { rows } = await sql<{ subjectType: string; subjectId: string }>`
    SELECT e."subjectType", e."subjectId" FROM label_store.erased_subject e
    WHERE e."erasedAt" >= ${since}
      AND e."subjectType" = ANY(${[...V3_SUBJECT_TYPES]}::text[])
      AND (e."subjectType", e."subjectId") > (${after.subjectType}, ${after.subjectId})
    ORDER BY e."subjectType", e."subjectId"
    LIMIT ${V3_DELETE_BATCH}::int
  `.execute(db);
  return rows;
}
