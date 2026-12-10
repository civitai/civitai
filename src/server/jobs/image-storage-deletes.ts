import { chunk } from 'lodash-es';
import { isProd } from '~/env/other';
import { env } from '~/env/server';
import { dbWrite } from '~/server/db/client';
import { createJob } from '~/server/jobs/job';
import { imageStorageDeletePayloadSchema } from '~/server/schema/job-queue.schema';
import { logToAxiom } from '~/server/logging/client';
import { deleteImageFromS3 } from '~/server/services/image.service';
import { uploadSourceKeyHolders } from '~/server/services/image-url-ownership';
import { headWithin } from '~/server/services/upload-copy.service';
import { getImageUploadProbeBackend } from '~/utils/s3-utils';
import { EntityType, JobQueueType } from '~/shared/utils/prisma/enums';

const STORAGE_DELETE_BATCH_SIZE = 500;
const OLDEST_SHARE = 100;
const CONCURRENCY = 5;
const LOCK_SECONDS = 20 * 60;
/**
 * No new batch starts past this. During a storage outage a single key can take minutes, and a run
 * that outlives its lock is joined by the next trigger working the same oldest rows.
 */
export const RUN_BUDGET_MS = 12 * 60 * 1000;
const DEADLINE_MARGIN_MS = 2 * 60 * 1000;

type QueueRow = { id: number; data: unknown };

/** Deletes the stored files of deleted images, queued by the DELETE itself (`deleteImageRows`). */
export const imageStorageDeletes = createJob(
  'image-storage-deletes',
  '* * * * *',
  async () => {
    const startedAt = Date.now();
    // The budget only stops new batches; this bounds the one in flight, before the lock lapses.
    const deadline = AbortSignal.timeout(LOCK_SECONDS * 1000 - DEADLINE_MARGIN_MS);

    // Mostly the newest first attempts, so one delete is not queued behind a whole account's wipe;
    // a share of the oldest, retries last, so keys that keep failing cannot hold back new deletes.
    // Failed rows keep their `createdAt`, which the overdue check (`JOB_QUEUE_OVERDUE_MINUTES`) reads.
    const queued = await dbWrite.$queryRaw<QueueRow[]>`
      (SELECT "entityId" AS id, data FROM "JobQueue"
       WHERE type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
         AND "entityType" = ${EntityType.Image}::"EntityType"
         AND data->>'attempted' IS NULL
       ORDER BY "createdAt" DESC
       LIMIT ${STORAGE_DELETE_BATCH_SIZE - OLDEST_SHARE})
      UNION ALL
      (SELECT "entityId" AS id, data FROM "JobQueue"
       WHERE type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
         AND "entityType" = ${EntityType.Image}::"EntityType"
       ORDER BY (data->>'attempted') IS NOT NULL, "createdAt" ASC
       LIMIT ${OLDEST_SHARE})
    `;
    const rows = [...new Map(queued.map((row) => [row.id, row])).values()];
    if (!rows.length) return { deleted: 0, skipped: 0, failed: 0, malformed: 0, unattempted: 0 };

    // A non-production database queued no production file, so its rows are dropped rather than left
    // to pile up and read as overdue. A non-prod app on production's database leaves them for
    // production's run.
    if (!env.DATABASE_IS_PROD) {
      await removeRows(rows);
      return { dropped: rows.length };
    }
    if (!isProd) return { wouldDelete: rows.length };

    const done: QueueRow[] = [];
    const failedIds: number[] = [];
    const malformed: number[] = [];
    let deleted = 0;
    let skipped = 0;
    let attempted = 0;

    // One lookup for the run skips held keys cheaply; a key about to go is checked again.
    const sourceKeys = rows.flatMap(({ data }) => {
      const parsed = imageStorageDeletePayloadSchema.safeParse(data);
      return parsed.success && parsed.data.sourceKey ? [parsed.data.sourceKey] : [];
    });
    const heldKeys = new Set((await uploadSourceKeyHolders([...new Set(sourceKeys)])).keys());

    for (const batch of chunk(rows, CONCURRENCY)) {
      if (Date.now() - startedAt > RUN_BUDGET_MS) break;
      attempted += batch.length;
      // Each row's file first, then its source key's own checks; the keys that pass are checked
      // for holders once for the batch, just before they go.
      const checked = await Promise.all(
        batch.map(async ({ id, data }) => {
          const payload = imageStorageDeletePayloadSchema.safeParse(data);
          // No key means nothing to delete and nothing to retry with.
          if (!payload.success) {
            malformed.push(id);
            done.push({ id, data });
            return null;
          }
          const { url, allVersions, keepShopArtwork, attempted, sourceKey } = payload.data;
          const outcome = await deleteImageFromS3({
            id,
            url,
            allVersions,
            keepShopArtwork,
            // Only the first failure purges the resize cache: an outage would otherwise re-purge
            // every queued key on every run.
            purgeOnFailure: !attempted,
            abortSignal: deadline,
          }).catch(() => 'failed' as const);
          // After the url, so a retry of this row deletes both.
          const sourceCheck =
            outcome !== 'failed' && sourceKey
              ? await checkSourceKey(id, sourceKey, heldKeys).catch(() => 'failed' as const)
              : undefined;
          return { id, data, outcome, sourceKey, sourceCheck, purgeOnFailure: !attempted };
        })
      );
      const ready = checked.filter((row) => row?.sourceCheck === 'ready');
      // The run's holder read can be minutes old: a save since may name the key.
      const heldNow = ready.length
        ? await uploadSourceKeyHolders([...new Set(ready.map((row) => row!.sourceKey!))])
        : new Map();
      await Promise.all(
        checked.map(async (row) => {
          if (!row) return;
          const { id, data, outcome, sourceKey, purgeOnFailure } = row;
          let sourceOutcome: string | undefined = row.sourceCheck;
          if (sourceOutcome === 'ready')
            sourceOutcome = heldNow.has(sourceKey!)
              ? 'skipped'
              : await deleteImageFromS3({
                  id,
                  url: sourceKey!,
                  purgeOnFailure,
                  queueOnFailure: false,
                  abortSignal: deadline,
                }).catch(() => 'failed' as const);
          if (outcome === 'failed' || sourceOutcome === 'failed') {
            failedIds.push(id);
            return;
          }
          if (outcome === 'deleted') deleted++;
          else skipped++;
          done.push({ id, data });
        })
      );
    }

    await removeRows(done);
    if (failedIds.length)
      await dbWrite.$executeRaw`
        UPDATE "JobQueue" SET data = data || '{"attempted": true}'::jsonb
        WHERE type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
          AND "entityType" = ${EntityType.Image}::"EntityType"
          AND "entityId" = ANY(${failedIds}::integer[])
          AND data->>'attempted' IS NULL
      `;

    if (malformed.length)
      logToAxiom({
        name: 'image-storage-deletes',
        type: 'warning',
        message: 'queued rows without a usable storage key were dropped',
        imageIds: malformed,
      });

    const result = {
      deleted,
      skipped,
      failed: failedIds.length,
      malformed: malformed.length,
      unattempted: rows.length - attempted,
    };
    logToAxiom({ name: 'image-storage-deletes', type: 'info', ...result });
    return result;
  },
  { lockExpiration: LOCK_SECONDS }
);

/**
 * Whether the client upload key a deleted row was copied from may go: no store read it at the
 * run's start, no block hold keeps it, and it still holds the bytes that were copied. A key that changed since, or whose copy this
 * row did not make, is left to the upload-source sweep, which scans changed bytes first. A failure
 * stays on this row, which keeps the key and these checks for the retry.
 */
async function checkSourceKey(
  id: number,
  key: string,
  heldKeys: Set<string>
): Promise<'ready' | 'skipped' | 'failed'> {
  if (heldKeys.has(key)) return 'skipped';
  // A block hold outranks every delete that queues the key, an owner's own erasure included.
  const [held] = await dbWrite.$queryRaw<unknown[]>`
    SELECT 1 FROM "UploadSourceBlockHold" WHERE key = ${key} LIMIT 1
  `;
  if (held) return 'skipped';
  // The sweep row this row's copy queued (`entityId` = the row), with what the copy read.
  const [entry] = await dbWrite.$queryRaw<{ sourceEtag: string | null }[]>`
    SELECT data->>'sourceEtag' AS "sourceEtag" FROM "JobQueue"
    WHERE type = ${JobQueueType.UploadSourceDelete}::"JobQueueType"
      AND "entityType" = ${EntityType.Image}::"EntityType" AND "entityId" = ${id}
      AND data->>'key' = ${key}
  `;
  if (!entry?.sourceEtag) return 'skipped';
  const { s3, bucket } = await getImageUploadProbeBackend();
  const head = await headWithin(s3, bucket, key);
  if (head.status === 'unknown') return 'failed';
  if (head.status === 'absent' || head.etag !== entry.sourceEtag) return 'skipped';
  return 'ready';
}

/**
 * Removes each row only as this run read it: one a delete re-queued since (a changed key, or an
 * upgrade to every version) stays for the next run.
 */
async function removeRows(rows: QueueRow[]) {
  if (!rows.length) return;
  const ids = rows.map((row) => row.id);
  const data = rows.map((row) => (row.data == null ? null : JSON.stringify(row.data)));
  await dbWrite.$executeRaw`
    DELETE FROM "JobQueue" q
    USING unnest(${ids}::integer[], ${data}::text[]) AS r(id, data)
    WHERE q.type = ${JobQueueType.ImageStorageDelete}::"JobQueueType"
      AND q."entityType" = ${EntityType.Image}::"EntityType"
      AND q."entityId" = r.id
      AND q.data IS NOT DISTINCT FROM r.data::jsonb
  `;
}
