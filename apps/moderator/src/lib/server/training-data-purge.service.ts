import { sql } from '@civitai/db/kysely';
import { dbRead, dbWrite } from './db';
import { recordModActivity, recordModActivityBatch } from './mod-activity';
import { DELETED_PURGE_DAYS, TRAINING_PURGE_DAYS } from '$lib/training-data-purge';

/**
 * The purge jobs (src/server/jobs/purge-replaced-files.ts for deleted files,
 * src/server/jobs/delete-old-training-data.ts for datasets past their run) write the metadata marks
 * this page reads and clears; the first reads the `confirmDeleted` place it records.
 */

export const PURGE_PAGE_SIZE = 50;
const GRACE = sql`now() - make_interval(days => ${sql.lit(DELETED_PURGE_DAYS)})`;
const deletedDue = sql`mf."deletedAt" < ${GRACE}`;

// Cast only text shaped like an ISO date that Postgres also accepts (PG16+), so a bad value (Feb 30,
// year 0) reads as no date instead of failing the query, and a word such as 'epoch' never casts.
const ISO_TIMESTAMP = String.raw`^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])([T ]([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]\d{2}(:?\d{2})?)?)?$`;
const safeTimestamp = (text: ReturnType<typeof sql>) =>
  sql`(CASE WHEN ${text} ~ ${ISO_TIMESTAMP} AND pg_input_is_valid(${text}, 'timestamptz')
    THEN (${text})::timestamptz END)`;
const results = sql`mf.metadata -> 'trainingResults'`;
// Keep in step with trainingClockSql in src/server/services/stored-object-purge.service.ts.
const trainingClock = sql`COALESCE(
  ${safeTimestamp(sql`${results} ->> 'completedAt'`)},
  ${safeTimestamp(sql`${results} ->> 'end_time'`)},
  (SELECT max(${safeTimestamp(sql`h ->> 'time'`)}) FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(${results} -> 'history') = 'array'
      THEN ${results} -> 'history' ELSE '[]'::jsonb END) h),
  mv."createdAt")`;
const trainingDueSince = sql`(${trainingClock} + make_interval(days => ${sql.lit(
  TRAINING_PURGE_DAYS
)}))`;

export type DueTrainingFile = {
  id: number;
  modelVersionId: number;
  url: string;
  /** What made it due: its deletion, or its run ending. */
  dueBy: 'deleted' | 'training';
  dueSince: Date;
  reason: string | null;
  /** Another live file that shares the object, so the dataset is not purged. */
  skipSharer: number | null;
  markedAt: string | null;
  attempts: number | null;
  heldAsOf: string | null;
  lastReport: { at: string; outcome: string; reason?: string } | null;
  confirmDeleted: { backend: string; bucket: string; key: string } | null;
};

// The jobs leave a version on an open report alone, as trainingDataOnOpenReportSql in the main app.
const onOpenReport = sql`EXISTS (
  SELECT 1 FROM "CsamReport" ocr
  WHERE (ocr."reportSentAt" IS NULL OR ocr."archivedAt" IS NULL)
    AND jsonb_typeof(ocr.details -> 'modelVersionIds') = 'array'
    AND ocr.details -> 'modelVersionIds' @> jsonb_build_array(mf."modelVersionId"))`;

// Marked rows stay listed so they can be cleared: the job's own draw leaves them out.
const dueRows = sql`
  FROM "ModelFile" mf
  LEFT JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
  WHERE mf.type = 'Training Data'
    AND NOT ${onOpenReport}
    AND (${deletedDue} OR (
      mf."dataPurged" IS NOT TRUE
      AND mf.visibility != 'Public'
      AND mv."uploadType" = 'Trained'
      AND mv."trainingStatus" IN ('InReview', 'Approved', 'Failed', 'Denied')
      AND ${trainingDueSince} < now()))`;

// purgeSkip first: it is permanent, while a purgeSkipReason from an earlier night can linger beside it.
const skipReason = sql`COALESCE(mf.metadata ->> 'purgeSkip', mf.metadata ->> 'purgeSkipReason')`;

const columns = sql`
  mf.id, mf."modelVersionId", mf.url,
  CASE WHEN ${deletedDue} THEN 'deleted' ELSE 'training' END AS "dueBy",
  CASE WHEN ${deletedDue}
    THEN mf."deletedAt" + make_interval(days => ${sql.lit(DELETED_PURGE_DAYS)})
    ELSE ${trainingDueSince} END AS "dueSince",
  ${skipReason} AS reason,
  (mf.metadata ->> 'purgeSkipSharer')::int AS "skipSharer",
  mf.metadata ->> 'purgeSkippedAt' AS "markedAt",
  (mf.metadata ->> 'purgeAttempts')::int AS attempts,
  mf.metadata ->> 'heldAsOf' AS "heldAsOf",
  mf.metadata -> 'lastPurgeReport' AS "lastReport",
  mf.metadata -> 'confirmDeleted' AS "confirmDeleted"`;

export async function listDueTrainingFiles(page: number) {
  const [{ rows }, { rows: total }] = await Promise.all([
    sql<DueTrainingFile>`SELECT ${columns} ${dueRows}
      ORDER BY "dueSince", mf.id
      LIMIT ${PURGE_PAGE_SIZE} OFFSET ${(page - 1) * PURGE_PAGE_SIZE}`.execute(dbRead),
    sql<{ count: number }>`SELECT count(*)::int AS count ${dueRows}`.execute(dbRead),
  ]);
  return { items: rows, total: total[0]?.count ?? 0 };
}

export async function exportDueTrainingFiles() {
  const { rows } = await sql<DueTrainingFile>`SELECT ${columns} ${dueRows}
    ORDER BY "dueSince", mf.id`.execute(dbRead);
  return rows;
}

const clearMark = sql`metadata - 'purgeSkippedAt' - 'purgeSkipReason' - 'purgeAttempts' - 'confirmDeleted' - 'heldAsOf' - 'purgeSkip' - 'purgeSkipSharer' - 'purgeMarkSharer'`;

/**
 * Clears one row's mark or hand confirmation, or every due row's mark with `reason`, so the next run
 * tries them again. Any deleted file type: the deleted-file job marks all of them, the list shows
 * Training Data.
 */
export async function retryPurge(
  userId: number,
  target: { fileId: number } | { reason: string }
): Promise<number> {
  const which =
    'fileId' in target ? sql`mf.id = ${target.fileId}` : sql`${skipReason} = ${target.reason}`;
  const { rows } = await sql<{ id: number }>`
    UPDATE "ModelFile" mf SET metadata = ${clearMark}
    WHERE ${which} AND mf.metadata ?| array['purgeSkipReason', 'confirmDeleted', 'purgeSkip']
      AND (${deletedDue} OR mf.id IN (SELECT mf.id ${dueRows}))
    RETURNING mf.id`.execute(dbWrite);
  await recordModActivityBatch({
    userId,
    entityType: 'modelFile',
    entityIds: rows.map((r) => r.id),
    activity: 'trainingDataPurgeRetry',
  });
  return rows.length;
}

export type StoredPlace = { backend: 'b2' | 'default'; bucket: string; key: string };

/**
 * Records that a person deleted the object by hand at `place`. The next purge run checks that place
 * and the recorded address before it drops the row. Any deleted-due Training Data row is accepted,
 * marked or not; the training purge does not read this.
 */
export async function confirmDeletedByHand(
  userId: number,
  fileId: number,
  place: StoredPlace
): Promise<boolean> {
  const confirmDeleted = { ...place, by: userId, at: new Date().toISOString() };
  const { rows } = await sql<{ id: number }>`
    UPDATE "ModelFile" mf
    SET metadata = COALESCE(mf.metadata, '{}'::jsonb) || jsonb_build_object(
      'confirmDeleted', ${JSON.stringify(confirmDeleted)}::jsonb)
    WHERE mf.id = ${fileId}
      AND mf.type = 'Training Data' AND ${deletedDue}
    RETURNING mf.id`.execute(dbWrite);
  if (!rows.length) return false;
  await recordModActivity({
    userId,
    entityType: 'modelFile',
    entityId: fileId,
    activity: 'trainingDataPurgeConfirmDeleted',
    details: place,
  });
  return true;
}
