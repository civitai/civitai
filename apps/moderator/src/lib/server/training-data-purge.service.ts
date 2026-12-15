import { sql } from '@civitai/db/kysely';
import { dbRead, dbWrite } from './db';
import { recordModActivity, recordModActivityBatch } from './mod-activity';

/**
 * Deleted Training Data files past their 30 days whose row the nightly purge has not dropped
 * yet, including rows it marked after setting `dataPurged`. The purge job (src/server/jobs/purge-replaced-files.ts) writes the marks and reads
 * `confirmDeleted`; this page only shows them and records a person's retry or confirmation.
 */

export const PURGE_PAGE_SIZE = 50;
const GRACE = sql`now() - interval '30 days'`;

export type DueTrainingFile = {
  id: number;
  modelVersionId: number;
  url: string;
  deletedAt: Date;
  reason: string | null;
  markedAt: string | null;
  attempts: number | null;
  heldAsOf: string | null;
  lastReport: { at: string; outcome: string; reason?: string } | null;
  confirmDeleted: { backend: string; bucket: string; key: string } | null;
};

const dueRows = sql`
  FROM "ModelFile" mf
  WHERE mf.type = 'Training Data'
    AND mf."deletedAt" < ${GRACE}`;

const columns = sql`
  mf.id, mf."modelVersionId", mf.url, mf."deletedAt",
  mf.metadata ->> 'purgeSkipReason' AS reason,
  mf.metadata ->> 'purgeSkippedAt' AS "markedAt",
  (mf.metadata ->> 'purgeAttempts')::int AS attempts,
  mf.metadata ->> 'heldAsOf' AS "heldAsOf",
  mf.metadata -> 'lastPurgeReport' AS "lastReport",
  mf.metadata -> 'confirmDeleted' AS "confirmDeleted"`;

/** Oldest deletion first, marked or not. */
export async function listDueTrainingFiles(page: number) {
  const [{ rows }, { rows: total }] = await Promise.all([
    sql<DueTrainingFile>`SELECT ${columns} ${dueRows}
      ORDER BY mf."deletedAt", mf.id
      LIMIT ${PURGE_PAGE_SIZE} OFFSET ${(page - 1) * PURGE_PAGE_SIZE}`.execute(dbRead),
    sql<{ count: number }>`SELECT count(*)::int AS count ${dueRows}`.execute(dbRead),
  ]);
  return { items: rows, total: total[0]?.count ?? 0 };
}

export async function exportDueTrainingFiles() {
  const { rows } = await sql<DueTrainingFile>`SELECT ${columns} ${dueRows}
    ORDER BY mf."deletedAt", mf.id`.execute(dbRead);
  return rows;
}

const clearMark = sql`metadata - 'purgeSkippedAt' - 'purgeSkipReason' - 'purgeAttempts' - 'confirmDeleted'`;

/**
 * Clears one row's mark or hand confirmation, or every due row's mark with `reason`, so the next run
 * tries them again. Any deleted file type: the job marks all of them, the list shows Training Data.
 */
export async function retryPurge(
  userId: number,
  target: { fileId: number } | { reason: string }
): Promise<number> {
  const which =
    'fileId' in target
      ? sql`mf.id = ${target.fileId}`
      : sql`mf.metadata ->> 'purgeSkipReason' = ${target.reason}`;
  const { rows } = await sql<{ id: number }>`
    UPDATE "ModelFile" mf SET metadata = ${clearMark}
    WHERE ${which} AND mf.metadata ?| array['purgeSkipReason', 'confirmDeleted']
      AND mf."deletedAt" < ${GRACE}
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
 * and the recorded address before it drops the row. Any due row is accepted, marked or not.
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
      AND mf.type = 'Training Data' AND mf."deletedAt" < ${GRACE}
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
