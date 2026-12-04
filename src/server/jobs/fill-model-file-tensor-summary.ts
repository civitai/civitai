import { dbKV } from '~/server/db/db-helpers';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { sql } from 'kysely';
import { logToAxiom, safeError } from '~/server/logging/client';
import { registerCounterWithLabels } from '~/server/prom/client';
import type { TensorSummaryFailure } from '~/server/services/tensor-metadata.service';
import {
  clearRetryMarker,
  readRetryMarker,
  storeTensorSummary,
} from '~/server/services/tensor-metadata.service';
import type { TensorSummaryFile } from '~/server/services/tensor-summary-fill.service';
import {
  hostFailure,
  postponed,
  readTensorSummary,
  tensorReadErrorMessage,
} from '~/server/services/tensor-summary-fill.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import type { ModelTensorSummary } from '~/utils/model-tensor-metadata';
import {
  CHECKPOINT_WEIGHT_FILE_TYPES,
  inferTensorMetadataFormat,
  isTransientTensorReadError,
  STANDALONE_WEIGHT_FILE_TYPES,
  storesTensorSummary,
} from '~/utils/model-tensor-metadata';
import { createJob } from './job';

// Each run reads at most a backfill batch and a retry batch, every read limited to 30 seconds; the
// two batches together keep a run inside its lock.
const BATCH_SIZE = 200;
const RETRY_BATCH_SIZE = 100;
const CONCURRENCY = 20;
// A run stops once at least this many reads have failed transiently and they are most of the reads
// so far: the host is down, and the files are left for a later run instead of being marked.
const OUTAGE_MIN_FAILURES = 10;
// After this many backfill runs in a row stopped by an outage, the batch's failures are marked for a
// retry and the cursor moves on: files that keep failing that way are not a host outage.
export const MAX_STALLED_RUNS = 30;

/**
 * Where the backfill has got to. `end` is the newest file id when it started; files after it are
 * filled when their scan finishes. Deleting the key starts a new pass over files still NULL.
 */
const BACKFILL_KEY = 'tensor-summary-backfill';
type BackfillProgress = { cursor: number; end: number; stalledRuns?: number };

/**
 * Files per outcome. A run that hits a host outage or stores bad markers still finishes without an
 * error. `deferred` counts files an outage left as they were, `retryable` files marked for a retry.
 */
export const tensorSummaryFillCounter = registerCounterWithLabels({
  name: 'tensor_summary_fill_files_total',
  help: 'Files the fill-model-file-tensor-summary job read, by outcome',
  labelNames: ['result'] as const,
});

type QueuedFile = TensorSummaryFile & {
  type: string;
  modelType: string;
  tensorSummary: unknown;
};
export type TensorSummaryReader = (file: QueuedFile) => Promise<ModelTensorSummary>;

/**
 * Backfills `ModelFile.tensorSummary` for the files that existed before scan-time filling, oldest
 * first, and reads again the files whose retry marker is due. Only the files pricing reads
 * precision from get one.
 */
export const fillModelFileTensorSummaryJob = createJob(
  'fill-model-file-tensor-summary',
  '* * * * *',
  async ({ checkIfCanceled }) => {
    const progress =
      (await dbKV.get<BackfillProgress>(BACKFILL_KEY)) ??
      ({ cursor: 0, end: await newestFileId() } satisfies BackfillProgress);
    let backfill: Awaited<ReturnType<typeof fillTensorSummaries>> | { done: true } = { done: true };
    if (progress.cursor < progress.end) {
      const files = await queuedFilesQuery(progress).execute();
      backfill = await fillTensorSummaries(files, readTensorSummary, checkIfCanceled, {
        stopOnOutage: stopsOnOutage(progress),
      });
      await dbKV.set(BACKFILL_KEY, nextBackfillProgress(progress, files, backfill.outage));
    }

    const due = await retryFilesQuery(new Date()).execute();
    const retries = await fillTensorSummaries(due, readTensorSummary, checkIfCanceled);
    return { backfill, retries };
  },
  { lockExpiration: 10 * 60 }
);

/** Whether an outage still holds the backfill, or it has stalled too long and moves on. */
export function stopsOnOutage(progress: BackfillProgress) {
  return (progress.stalledRuns ?? 0) < MAX_STALLED_RUNS;
}

/** An outage leaves its files NULL, so the cursor waits for them; a short batch was the last. */
export function nextBackfillProgress(
  progress: BackfillProgress,
  files: { id: number }[],
  outage: boolean
): BackfillProgress {
  if (outage) return { ...progress, stalledRuns: (progress.stalledRuns ?? 0) + 1 };
  const cursor = files.length < BATCH_SIZE ? progress.end : files[files.length - 1].id;
  return { ...progress, cursor, stalledRuns: 0 };
}

async function newestFileId() {
  const { max } = await kyselyWrite
    .selectFrom('ModelFile')
    .select((eb) => eb.fn.max('id').as('max'))
    .executeTakeFirstOrThrow();
  return max ?? 0;
}

/** Scanned files pricing may read precision from. */
function weightFilesQuery() {
  // primary: a replica behind by more than a minute would hand the next run the files this one wrote.
  return kyselyWrite
    .selectFrom('ModelFile as mf')
    .innerJoin('ModelVersion as mv', 'mv.id', 'mf.modelVersionId')
    .innerJoin('Model as m', 'm.id', 'mv.modelId')
    .select([
      'mf.id',
      'mf.url',
      'mf.name',
      'mf.type',
      'mf.metadata',
      'mf.sizeKB',
      'mf.dataPurged',
      'mf.replacedAt',
      'mf.scannedAt',
      'mf.tensorSummary',
      'm.type as modelType',
    ])
    .where('mf.scannedAt', 'is not', null)
    .where((eb) =>
      eb.or([
        eb('mf.type', 'in', STANDALONE_WEIGHT_FILE_TYPES),
        eb.and([
          eb('m.type', '=', 'Checkpoint'),
          eb('mf.type', 'in', [...CHECKPOINT_WEIGHT_FILE_TYPES]),
        ]),
      ])
    );
}

/** Unread files after the cursor, up to the end. */
export function queuedFilesQuery({ cursor, end }: BackfillProgress) {
  return weightFilesQuery()
    .where('mf.id', '>', cursor)
    .where('mf.id', '<=', end)
    .where('mf.tensorSummary', 'is', null)
    .orderBy('mf.id', 'asc')
    .limit(BATCH_SIZE);
}

/** Files whose retry marker is due. */
export function retryFilesQuery(now: Date) {
  return (
    weightFilesQuery()
      // Written as the retry index's predicate, with the literal, so the planner uses that index.
      .where(sql<boolean>`mf."tensorSummary" ->> 'retryable' = 'true'`)
      .where(sql`(mf."tensorSummary" ->> 'retryAt')::timestamptz`, '<', now)
      .orderBy('mf.id', 'asc')
      .limit(RETRY_BATCH_SIZE)
  );
}

export async function fillTensorSummaries(
  queued: QueuedFile[],
  read: TensorSummaryReader,
  checkIfCanceled: () => void = () => undefined,
  { stopOnOutage = true }: { stopOnOutage?: boolean } = {}
) {
  // GGUF and other formats carry no precision pricing reads; they are left NULL.
  const inScope = (file: QueuedFile) =>
    storesTensorSummary({
      modelType: file.modelType,
      fileType: file.type,
      format: inferTensorMetadataFormat({
        name: file.name,
        metadata: file.metadata as BasicFileMetadata | null,
      }),
    });
  const files = queued.filter(inScope);
  // A file marked due by type alone, or no longer in scope: without this it is selected every run.
  for (const file of queued) {
    const marker = readRetryMarker(file.tensorSummary);
    if (marker && !inScope(file)) await clearRetryMarker(file, marker);
  }

  let finished = 0;
  let stored = 0;
  let unreadable = 0;
  const transient: { file: QueuedFile; error: unknown }[] = [];
  // Latched: once reads are skipped, later successes must not clear it, or the cursor passes them.
  let tripped = false;
  const isOutage = () =>
    (tripped ||=
      stopOnOutage && transient.length >= OUTAGE_MIN_FAILURES && transient.length * 2 > finished);

  await limitConcurrency(
    files.map((file) => async () => {
      checkIfCanceled();
      if (isOutage()) return;

      let result: ModelTensorSummary | TensorSummaryFailure;
      try {
        result = await read(file);
        stored++;
      } catch (error) {
        if (isTransientTensorReadError(error)) {
          transient.push({ file, error });
          return;
        }
        result = { error: tensorReadErrorMessage(error) };
        unreadable++;
      } finally {
        finished++;
      }
      await storeTensorSummary(file, result, readRetryMarker(file.tensorSummary));
    }),
    CONCURRENCY
  );

  const outage = isOutage();
  let retryable = 0;
  let deferred = 0;
  // Mark each failure for a retry an hour on, or give up once it has failed often. An outage is not
  // the file's fault: a marked file is pushed back without spending an attempt, and one not yet
  // marked stays NULL for the cursor to come back to.
  for (const { file, error } of transient) {
    const marker = readRetryMarker(file.tensorSummary);
    if (outage) {
      deferred++;
      if (marker) await storeTensorSummary(file, postponed(error, marker), marker);
      continue;
    }
    const failure = hostFailure(error, marker);
    if ('retryable' in failure) retryable++;
    else unreadable++;
    await storeTensorSummary(file, failure, marker);
  }
  tensorSummaryFillCounter.inc({ result: 'stored' }, stored);
  tensorSummaryFillCounter.inc({ result: 'unreadable' }, unreadable);
  tensorSummaryFillCounter.inc({ result: 'retryable' }, retryable);
  tensorSummaryFillCounter.inc({ result: 'deferred' }, deferred);
  if (transient.length) {
    logToAxiom({
      type: 'warning',
      ...safeError(transient[0].error),
      name: 'fill-model-file-tensor-summary',
      payload: {
        outage,
        transientFailures: transient.length,
        fileIds: transient.map((t) => t.file.id),
      },
    });
  }

  return { read: files.length, stored, unreadable, transient: transient.length, outage };
}
