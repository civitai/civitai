import { sql, type Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';

// The label store routines V3 shadow producers write and delete through, from the hand-applied migration
// `20280103120000_label_store_v3_shadow`. label_store is outside Prisma, so these are raw SQL.

/** The ClickHouse table every V3 prediction is mirrored to (src/server/clickhouse/migrations/2026-12-04-v3-shadow-predictions.sql). */
export const V3_CLICKHOUSE_TABLE = 'v3ShadowPredictions';

/**
 * A producer's run id in both stores: `<head>@<sha>/<surface>`. Surfaces share a head, so the surface keeps one
 * surface's undo off another's rows.
 */
export const v3SourceRef = (head: string, sha: string, surface: string) =>
  `${head}@${sha}/${surface}`;
export const V3_SOURCE_REF_PATTERN = /^[a-z][a-z0-9_]*@[0-9a-f]{12}\/[a-z][a-z0-9_]*$/;

/** At most this many rows per delete call, as the routines enforce. */
export const V3_DELETE_BATCH = 5000;

/** The subject types V3 writes. */
const V3_SUBJECT_TYPES = [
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
  'delete_expired_v3_predictions(timestamptz)',
  'v3_subject_page(bigint, integer)',
  'v3_erased_page(timestamptz, text, text, integer)',
  'v3_allowed(integer)',
  'v3_allowed_owner(integer)',
  'v3_subject_allowed(text, text)',
  // Added in a later revision of the migration: an environment on the earlier one reads as not applied.
  'v3_unpublished_minor(text, jsonb)',
  'v3_owner_media_held(integer)',
  'v3_route(text, text)',
];
const PRODUCER_ROUTINES = ['v3_route(text, text)', 'submit_predictions(jsonb)'];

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

/** Where V3 may put this subject's scores. Treat anything but 'general' as restricted: F writes only 'general'. */
export async function v3SubjectRoute(db: Kysely<DB>, subjectType: string, subjectId: string) {
  const { rows } = await sql<{ route: string | null }>`
    SELECT label_store.v3_route(${subjectType}, ${subjectId}) AS route
  `.execute(db);
  return rows[0]?.route ?? 'restricted';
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
 * Records one prediction through `submit_predictions`, only while the subject routes to 'general'. 'restricted' =
 * it routes anywhere else and nothing was written.
 */
export type V3SubmitResult = {
  status: 'recorded' | 'duplicate' | 'rejected' | 'restricted';
  error: string | null;
};

/** submit_prediction's refusal of a V3 question on a subject not routed to 'general'. */
const V3_RESTRICTED_ERROR = 'submit_prediction: V3 subject is restricted';

export async function submitV3Prediction(db: Kysely<DB>, p: V3Prediction): Promise<V3SubmitResult> {
  const item = JSON.stringify({ ...p, predictedAt: p.predictedAt.toISOString() });
  const { rows } = await sql<{
    status: 'recorded' | 'duplicate' | 'rejected';
    error: string | null;
  }>`
    SELECT s.status, s.error FROM label_store.submit_predictions(jsonb_build_array(${item}::jsonb)) s
  `.execute(db);
  const [row] = rows;
  // submit_prediction routes the subject itself and refuses anything not 'general'; one route read per write.
  if (!row || (row.status === 'rejected' && row.error?.includes(V3_RESTRICTED_ERROR)))
    return { status: 'restricted', error: null };
  return row;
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

/** One page of subjects holding V3 predictions, after `afterId`, with each one's route now. */
export async function v3SubjectPage(db: Kysely<DB>, afterId: string, limit: number) {
  const { rows } = await sql<{
    id: string;
    subjectType: string;
    subjectId: string;
    route: string | null;
  }>`
    SELECT p."id"::text AS "id", p."subjectType", p."subjectId", p."route"
    FROM label_store.v3_subject_page(${afterId}::bigint, ${limit}::int) p
  `.execute(db);
  return rows;
}

/** Deletes one batch of V3 predictions made before `before`. Returns how many. */
export async function deleteExpiredV3Batch(db: Kysely<DB>, before: Date) {
  const { rows } = await sql<{ n: number }>`
    SELECT label_store.delete_expired_v3_predictions(${before}::timestamptz) AS n
  `.execute(db);
  return rows[0].n;
}

/** One page of V3-type subjects erased since `since`, after the (subjectType, subjectId) key. */
export async function erasedV3SubjectPage(
  db: Kysely<DB>,
  since: Date,
  after: { subjectType: string; subjectId: string },
  limit: number
) {
  const { rows } = await sql<{ subjectType: string; subjectId: string }>`
    SELECT e."subjectType", e."subjectId"
    FROM label_store.v3_erased_page(
      ${since}::timestamptz, ${after.subjectType}, ${after.subjectId}, ${limit}::int
    ) e
  `.execute(db);
  return rows;
}
