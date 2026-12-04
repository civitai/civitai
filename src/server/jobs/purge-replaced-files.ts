import { Prisma } from '@prisma/client';
import { dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { deleteModelFileObject } from '~/utils/s3-utils';
import { deregisterFileLocationsByFile } from '~/utils/storage-resolver';
import { createJob } from '~/server/jobs/job';
import { trainingDataOnOpenReportSql } from '~/server/services/training-data-restricted.service';

const GRACE_DAYS = 30;
/** Deleted files purged per run; the rest wait for the next night. */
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

type DeletedRow = { id: number; url: string; dataPurged: boolean };

/** Removes Training Data an owner deleted more than GRACE_DAYS ago: its object, then its row. */
export async function processDeletedFiles(rows: DeletedRow[]) {
  let purged = 0;
  let failed = 0;
  let skipped = 0;
  for (const { id, url, dataPurged } of rows) {
    try {
      if (!dataPurged) {
        const outcome = await deleteModelFileObject(url, id);
        // `still-referenced`: another file owns the object too, so it stays and only this row goes,
        // as an immediate delete did. Any other skip leaves both for the next run.
        if (!outcome.deleted && outcome.reason !== 'still-referenced') {
          skipped += 1;
          logJob({
            type: 'info',
            message: 'deleted-file purge skipped, object left in place',
            data: { modelFileId: id, reason: outcome.reason },
          });
          continue;
        }
      }
      await dbWrite.$executeRaw`DELETE FROM "ModelFile" WHERE id = ${id} AND "deletedAt" IS NOT NULL`;
      await deregisterFileLocationsByFile([id]);
      purged += 1;
    } catch (e) {
      failed += 1;
      logJob({
        message: 'deleted-file purge error',
        data: { modelFileId: id, error: (e as Error)?.message },
      });
    }
  }
  return { purged, failed, skipped };
}

export function buildDeletedFilesQuery(): Prisma.Sql {
  const onOpenReport = trainingDataOnOpenReportSql(Prisma.raw('mf."modelVersionId"'));
  return Prisma.sql`
    SELECT mf.id, mf.url, mf."dataPurged"
    FROM "ModelFile" mf
    WHERE mf."deletedAt" < now() - make_interval(days => ${Prisma.raw(String(GRACE_DAYS))})
      AND NOT ${onOpenReport}
    ORDER BY mf."deletedAt"
    LIMIT ${Prisma.raw(String(DELETED_PURGE_LIMIT))}
  `;
}

export const purgeReplacedFilesJob = createJob('purge-replaced-files', '15 11 * * *', async () => {
  const rows = await dbWrite.$queryRaw<ReplacedRow[]>(buildReplacedFilesQuery());
  if (rows.length > 0) {
    const { purged, failed, skipped } = await processReplacedFiles(rows);
    logJob({ type: 'info', message: 'finished', data: { purged, failed, skipped } });
  }
  const deleted = await dbWrite.$queryRaw<DeletedRow[]>(buildDeletedFilesQuery());
  if (deleted.length > 0) {
    const { purged, failed, skipped } = await processDeletedFiles(deleted);
    logJob({ type: 'info', message: 'deleted files finished', data: { purged, failed, skipped } });
  }
  return { status: 'ok' };
});
