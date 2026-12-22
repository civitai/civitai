import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { notifyModAlert } from '~/server/common/mod-alert';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  confirmPlacesEmpty,
  isRetryableMark,
  mergeMetadata,
  purgeStoredObject,
  readBlocking,
  recordedUrls,
  QUARANTINE_MARKS,
  RETRYABLE_MARKS,
  type StoredObject,
  writeMark,
} from '~/server/services/stored-object-purge.service';
import { deleteModelFileObject } from '~/utils/s3-utils';
import { deregisterFileLocationsByFile, locateStoredObject } from '~/utils/storage-resolver';
import { createJob } from '~/server/jobs/job';
import { trainingDataOnOpenReportSql } from '~/server/services/training-data-restricted.service';

const GRACE_DAYS = 30;
/** Per-run cap; the remainder waits for the next run. */
const DELETED_PURGE_LIMIT = 1000;

const logJob = (data: MixedObject) =>
  logToAxiom({ name: 'purge-replaced-files', type: 'error', ...data }, 'webhooks');

type ReplacedRow = { id: number; url: string };

export async function processReplacedFiles(rows: ReplacedRow[]) {
  let purged = 0;
  let failed = 0;
  let skipped = 0;
  for (const { id, url } of rows) {
    try {
      // Refcount-guarded: skips the S3 delete if another live ModelFile still
      // references this url. Do NOT swap for raw deleteObject. excludeId=id is
      // required — this job keeps the row (only sets dataPurged), so without
      // excluding its own id the guard would always find the row as a "live"
      // reference to its own url and silently no-op forever.
      const outcome = await deleteModelFileObject(url, id);
      // 🔴 A SKIP IS NOT A PURGE. Every non-deleting outcome means the object is still there, so
      // setting `dataPurged` on one records a deletion that did not happen and drops the row out
      // of this query permanently while the bytes remain. It used to do exactly that, because the
      // helper reported a skip and a success identically (both "did not throw"). A skip is not a
      // failure either — `still-referenced` is the guard working — so it is counted separately.
      if (!outcome.deleted) {
        skipped += 1;
        logJob({
          type: 'info',
          message: 'purge skipped, object left in place',
          data: { modelFileId: id, reason: outcome.reason },
        });
        continue;
      }
      await dbWrite.modelFile.update({ where: { id }, data: { dataPurged: true } });
      purged += 1;
    } catch (e) {
      failed += 1;
      logJob({ message: 'purge error', data: { modelFileId: id, error: (e as Error)?.message } });
    }
  }
  return { purged, failed, skipped };
}

// The grace period is inlined as a literal: Prisma binds a JS number as int8 and
// `make_interval` only takes int4, so an interpolated parameter fails to resolve the
// function (42883) at plan time — the statement throws before any row is examined.
export function buildReplacedFilesQuery(): Prisma.Sql {
  const onOpenReport = Prisma.sql`(mf."modelVersionId" IS NOT NULL AND ${trainingDataOnOpenReportSql(
    Prisma.raw('mf."modelVersionId"')
  )})`;
  return Prisma.sql`
    SELECT mf.id, mf.url
    FROM "ModelFile" mf
    WHERE mf."replacedAt" < now() - make_interval(days => ${Prisma.raw(String(GRACE_DAYS))})
      AND mf."dataPurged" IS NOT TRUE
      AND NOT ${onOpenReport}
  `;
}

type DeletedRow = {
  id: number;
  url: string;
  dataPurged: boolean;
  deletedAt: Date;
  purgeAttempts: number | null;
  purgeSkipReason: string | null;
};

const RUN_BUDGET_MS = 45 * 60_000;
/** Kept back from the main pass for the retry and confirm passes. */
const RETRY_RESERVE_MS = 10 * 60_000;
const RETRY_LIMIT = 200;
const MAX_CONSECUTIVE_DEPENDENCY_ERRORS = 5;
/** A row still waiting for the resolver this long after it came due is called out in the alert. */
const NEEDS_LOCATE_OVERDUE_DAYS = 3;

const DEPENDENCY_FAILURES: ReadonlySet<string> = new Set([
  'locate-failed',
  'locate-timeout',
  'b2-failed',
  'r2-failed',
]);

export type DeletedRunCounts = Record<string, number>;

type RunState = {
  deadline: number;
  checkIfCanceled: () => void;
  counts: DeletedRunCounts;
  /** Ids of rows left marked for a person, for the alert. */
  needsPerson: number[];
  needsLocateOverdue: number;
  consecutiveDependencyErrors: number;
};

const count = (state: RunState, key: string) => {
  state.counts[key] = (state.counts[key] ?? 0) + 1;
};

/** Leaves the row and its object, and takes the row out of the main queue until it is retried. */
async function markRow(state: RunState, row: DeletedRow, reason: string) {
  const final = await writeMark(row, reason);
  count(state, `marked:${final}`);
  if (!isRetryableMark(final) && final !== 'needs-locate') state.needsPerson.push(row.id);
}

/** Drops the row only while it is as the run read it: same url, still past its 30 days. */
const deleteDueRow = async (row: { id: number; url: string }) =>
  (await dbWrite.$executeRaw`
    DELETE FROM "ModelFile" WHERE id = ${row.id} AND url = ${row.url}
      AND "deletedAt" < now() - ${Prisma.raw(String(GRACE_DAYS))} * interval '1 day'`) > 0;

/** Deregisters the file, then drops the row; a deregister that did not happen keeps it, purged. */
async function dropRow(state: RunState, row: DeletedRow, locate: 'found' | 'none') {
  if (locate === 'found') {
    const result = await deregisterFileLocationsByFile([row.id]);
    if (!result || result.deleted < 1) {
      await dbWrite.$executeRaw`UPDATE "ModelFile" SET "dataPurged" = true WHERE id = ${row.id}`;
      await markRow(state, row, 'deregister-failed');
      return;
    }
  }
  if (!(await deleteDueRow(row))) count(state, 'row-changed');
}

const isOverdue = (row: DeletedRow) =>
  row.deletedAt.getTime() <
  Date.now() - (GRACE_DAYS + NEEDS_LOCATE_OVERDUE_DAYS) * 24 * 60 * 60_000;

async function purgeDeletedRow(state: RunState, row: DeletedRow) {
  const result = await purgeStoredObject({
    fileId: row.id,
    url: row.url,
    dataPurged: row.dataPurged,
    deletedHere: row.purgeSkipReason === 'deregister-failed',
    log: (entry) => logJob({ type: 'info', message: 'deleting stored object', data: entry }),
  });
  const reason = result.outcome === 'marked' ? result.reason : undefined;
  state.consecutiveDependencyErrors =
    reason && DEPENDENCY_FAILURES.has(reason) ? state.consecutiveDependencyErrors + 1 : 0;
  if (reason === 'needs-locate' && isOverdue(row)) state.needsLocateOverdue += 1;

  switch (result.outcome) {
    case 'purged':
    case 'already-gone':
      count(state, result.outcome);
      return dropRow(state, row, result.locate);
    case 'row-changed':
      return count(state, 'row-changed');
    case 'held':
      count(state, 'held');
      return mergeMetadata(row.id, { heldAsOf: new Date().toISOString() });
    case 'report-only':
      count(state, 'report-only');
      logJob({
        type: 'info',
        message: 'deleted-file purge report-only',
        data: { modelFileId: row.id, wouldDelete: result.wouldDelete },
      });
      return mergeMetadata(row.id, {
        lastPurgeReport: { at: new Date().toISOString(), outcome: 'report-only' },
      });
    case 'marked':
      // While deletes are off the row is not marked: it stays in the main queue, reported.
      if (await isFlipt(FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE)) {
        await markRow(state, row, result.reason);
        // Its own key: `purgeSkipSharer` belongs to the training purge's permanent mark. Null clears
        // a sharer an earlier mark named.
        return mergeMetadata(row.id, { purgeMarkSharer: result.sharer ?? null });
      }
      count(state, `report:${result.reason}`);
      return mergeMetadata(row.id, {
        lastPurgeReport: {
          at: new Date().toISOString(),
          outcome: 'marked',
          reason: result.reason,
          sharer: result.sharer,
        },
      });
  }
}

/** Runs each row until the deadline, a cancel, or too many dependency errors in a row. */
async function runRows(state: RunState, rows: DeletedRow[], stopAt: number) {
  for (const row of rows) {
    state.checkIfCanceled();
    if (Date.now() >= stopAt) return count(state, 'stopped:budget');
    if (state.consecutiveDependencyErrors >= MAX_CONSECUTIVE_DEPENDENCY_ERRORS)
      return count(state, 'stopped:dependency-errors');
    try {
      await purgeDeletedRow(state, row);
    } catch (e) {
      count(state, 'error');
      state.consecutiveDependencyErrors += 1;
      logJob({
        message: 'deleted-file purge error',
        data: { modelFileId: row.id, error: (e as Error)?.message },
      });
    }
  }
}

// A row whose object the training purge deleted with its group counts as purged.
const deletedRowColumns = Prisma.sql`
  mf.id, mf.url, mf."deletedAt",
  (mf."dataPurged" OR COALESCE(mf.metadata ? 'purgedWithFile', false)) AS "dataPurged",
  -- A training-purge quarantine mark's attempts were not this job's, so it starts its own count.
  CASE WHEN mf.metadata ->> 'purgeSkipReason' = ANY(${[...QUARANTINE_MARKS]}::text[]) THEN NULL
    ELSE (mf.metadata ->> 'purgeAttempts')::int END AS "purgeAttempts",
  mf.metadata ->> 'purgeSkipReason' AS "purgeSkipReason"`;

const pastGrace = Prisma.sql`mf."deletedAt" < now() - make_interval(days => ${Prisma.raw(
  String(GRACE_DAYS)
)})`;

export function buildDeletedFilesQuery(): Prisma.Sql {
  const onOpenReport = trainingDataOnOpenReportSql(Prisma.raw('mf."modelVersionId"'));
  return Prisma.sql`
    SELECT ${deletedRowColumns}
    FROM "ModelFile" mf
    WHERE ${pastGrace}
      AND NOT (COALESCE(mf.metadata, '{}'::jsonb) ? 'confirmDeleted')
      AND (NOT (COALESCE(mf.metadata, '{}'::jsonb) ? 'purgeSkippedAt')
        OR mf.metadata ->> 'purgeSkipReason' = ANY(${[...QUARANTINE_MARKS]}::text[]))
      AND NOT ${onOpenReport}
    ORDER BY mf."deletedAt"
    LIMIT ${Prisma.raw(String(DELETED_PURGE_LIMIT))}
  `;
}

/** Marks made before `before`, so a row marked in this run waits for the next. */
export function buildRetryQuery(before: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT ${deletedRowColumns}
    FROM "ModelFile" mf
    WHERE mf.metadata ->> 'purgeSkipReason' = ANY(${[...RETRYABLE_MARKS]}::text[])
      AND mf."deletedAt" < now() - make_interval(days => ${Prisma.raw(String(GRACE_DAYS))})
      AND NOT (mf.metadata ? 'confirmDeleted')
      AND (mf.metadata ->> 'purgeSkippedAt') < ${before.toISOString()}
    ORDER BY mf.metadata ->> 'purgeSkippedAt'
    LIMIT ${Prisma.raw(String(RETRY_LIMIT))}
  `;
}

/** With the lookup on, rows marked only for want of it rejoin the main queue in date order. */
const clearNeedsLocateMarks = () => dbWrite.$executeRaw`
  UPDATE "ModelFile"
  SET metadata = metadata - 'purgeSkippedAt' - 'purgeSkipReason' - 'purgeAttempts'
  WHERE "deletedAt" IS NOT NULL AND metadata ->> 'purgeSkipReason' = 'needs-locate'`;

const noteConfirm = (id: number, reason: string) =>
  mergeMetadata(id, {
    lastPurgeReport: { at: new Date().toISOString(), outcome: 'confirm', reason },
  });

type ConfirmRow = {
  id: number;
  url: string;
  modelVersionId: number;
  entered: unknown;
};

const enteredPlace = (entered: unknown): StoredObject | null => {
  const e = entered as Partial<StoredObject> | null;
  if (!e || (e.backend !== 'b2' && e.backend !== 'default')) return null;
  if (typeof e.bucket !== 'string' || typeof e.key !== 'string') return null;
  return { backend: e.backend, bucket: e.bucket, key: e.key };
};

/**
 * The hand path: a person deleted the object and entered where it was. The row is dropped only when
 * that place and the recorded address hold nothing, and no hold has appeared since.
 */
async function confirmDeletedRows(state: RunState) {
  const rows = await dbWrite.$queryRaw<ConfirmRow[]>`
    SELECT mf.id, mf.url, mf."modelVersionId", mf.metadata -> 'confirmDeleted' AS entered
    FROM "ModelFile" mf
    WHERE mf."deletedAt" < now() - make_interval(days => ${Prisma.raw(String(GRACE_DAYS))})
      AND mf.metadata ? 'confirmDeleted'
    ORDER BY mf."deletedAt"
    LIMIT ${Prisma.raw(String(RETRY_LIMIT))}`;
  for (const row of rows) {
    state.checkIfCanceled();
    if (Date.now() >= state.deadline) return count(state, 'stopped:budget');
    const entered = enteredPlace(row.entered);
    // Without the lookup, a place only the resolver knows would go unchecked.
    const located = (await isFlipt(FLIPT_FEATURE_FLAGS.STORAGE_RESOLVER_LOCATE))
      ? await locateStoredObject(row.id)
      : null;
    const object = located?.status === 'found' ? located.object : null;
    const check = !located
      ? 'waiting-for-lookup'
      : located.status === 'failed'
      ? 'not-checked'
      : !entered
      ? 'not-allowed'
      : await confirmPlacesEmpty(row.url, entered, object);
    if (check !== 'empty' || !located) {
      count(state, `confirm:${check}`);
      // confirmDeleted keeps the row off the automatic delete; only this pass re-checks it, each night.
      await noteConfirm(row.id, check);
      if (check === 'not-empty' || check === 'key-mismatch' || check === 'not-allowed')
        state.needsPerson.push(row.id);
      continue;
    }
    const blocking = await readBlocking({
      fileId: row.id,
      url: row.url,
      otherFileIds: object?.otherFileIds ?? [],
      otherAttachments: object?.otherAttachmentCount ?? 0,
      urls: recordedUrls(row.url, object),
    });
    if (blocking === 'row-changed') {
      count(state, 'row-changed');
      continue;
    }
    if (blocking === 'held') {
      count(state, 'held');
      await mergeMetadata(row.id, { heldAsOf: new Date().toISOString() });
      continue;
    }
    // Another live file uses the object the person deleted: that file needs a person now.
    if (blocking === 'shared') {
      count(state, 'confirm:shared');
      await noteConfirm(row.id, 'shared');
      state.needsPerson.push(row.id);
      continue;
    }
    const result =
      located.status === 'none' ? { deleted: 1 } : await deregisterFileLocationsByFile([row.id]);
    if (!result || result.deleted < 1) {
      count(state, 'confirm:deregister-failed');
      await noteConfirm(row.id, 'deregister-failed');
      continue;
    }
    count(state, (await deleteDueRow(row)) ? 'confirm:dropped' : 'row-changed');
  }
}

export async function processDeletedFiles({
  startedAt,
  checkIfCanceled = () => undefined,
}: {
  startedAt: number;
  checkIfCanceled?: () => void;
}) {
  const state: RunState = {
    deadline: startedAt + RUN_BUDGET_MS,
    checkIfCanceled,
    counts: {},
    needsPerson: [],
    needsLocateOverdue: 0,
    consecutiveDependencyErrors: 0,
  };
  if (await isFlipt(FLIPT_FEATURE_FLAGS.STORAGE_RESOLVER_LOCATE)) await clearNeedsLocateMarks();

  const due = await dbWrite.$queryRaw<DeletedRow[]>(buildDeletedFilesQuery());
  await runRows(state, due, state.deadline - RETRY_RESERVE_MS);
  state.consecutiveDependencyErrors = 0;
  const retry = await dbWrite.$queryRaw<DeletedRow[]>(buildRetryQuery(new Date(startedAt)));
  await runRows(state, retry, state.deadline);
  await confirmDeletedRows(state);
  return state;
}

// Discord rejects an embed description over 4096 characters, and with it the whole alert.
const NEEDS_PERSON_LISTED = 50;

export function alertText({
  counts,
  needsPerson,
  needsLocateOverdue,
}: Pick<RunState, 'counts' | 'needsPerson' | 'needsLocateOverdue'>) {
  const lines = Object.entries(counts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, n]) => `${key}: ${n}`);
  if (needsLocateOverdue)
    lines.push(
      `${needsLocateOverdue} file(s) waiting for the storage lookup more than ${NEEDS_LOCATE_OVERDUE_DAYS} days past due`
    );
  if (needsPerson.length) {
    const more = needsPerson.length - NEEDS_PERSON_LISTED;
    lines.push(
      `Needs a person: ${needsPerson.slice(0, NEEDS_PERSON_LISTED).join(', ')}` +
        (more > 0 ? ` and ${more} more` : '')
    );
  }
  return lines.join('\n');
}

export const purgeReplacedFilesJob = createJob(
  'purge-replaced-files',
  '15 11 * * *',
  async ({ checkIfCanceled }) => {
    const startedAt = Date.now();
    const rows = await dbWrite.$queryRaw<ReplacedRow[]>(buildReplacedFilesQuery());
    if (rows.length > 0) {
      const { purged, failed, skipped } = await processReplacedFiles(rows);
      logJob({ type: 'info', message: 'finished', data: { purged, failed, skipped } });
    }
    const run = await processDeletedFiles({ startedAt, checkIfCanceled });
    logJob({ type: 'info', message: 'deleted files finished', data: run.counts });
    if (Object.keys(run.counts).length) {
      const outcome = await notifyModAlert('Deleted model files: nightly purge', alertText(run));
      if (outcome !== 'delivered')
        logJob({ message: 'deleted-file purge alert not delivered', data: { outcome } });
    }
    return { status: 'ok' };
  },
  { lockExpiration: 55 * 60, keepLockOnDisconnect: true }
);
