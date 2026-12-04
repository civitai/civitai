import { dbKV } from '~/server/db/db-helpers';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom, safeError } from '~/server/logging/client';
import { registerCounterWithLabels } from '~/server/prom/client';
import type { TensorSummaryFailure } from '~/server/services/tensor-metadata.service';
import { storeTensorSummary } from '~/server/services/tensor-metadata.service';
import type { TensorSummaryFile } from '~/server/services/tensor-summary-fill.service';
import {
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

// At most ten rounds of reads, each limited to 30 seconds, keeps a run well inside its lock.
const BATCH_SIZE = 200;
const CONCURRENCY = 20;
// A run stops once at least this many reads have failed transiently and they are most of the reads
// so far: the host is down, and the files are left for a later run instead of being marked.
const OUTAGE_MIN_FAILURES = 10;

/**
 * Where the backfill has got to. `end` is the newest file id when it started; files after it are
 * filled when their scan finishes. Deleting the key starts a new pass over files still NULL, e.g.
 * after setting the retryable markers back to NULL.
 */
const BACKFILL_KEY = 'tensor-summary-backfill';
type BackfillProgress = { cursor: number; end: number };

/**
 * Files per outcome. A run that hits a host outage or stores bad markers still finishes without an
 * error. `deferred` counts files an outage left queued, `retryable` files marked for a later retry.
 */
export const tensorSummaryFillCounter = registerCounterWithLabels({
  name: 'tensor_summary_fill_files_total',
  help: 'Files the fill-model-file-tensor-summary job read, by outcome',
  labelNames: ['result'] as const,
});

type QueuedFile = TensorSummaryFile & { type: string; modelType: string };
export type TensorSummaryReader = (file: QueuedFile) => Promise<ModelTensorSummary>;

/**
 * Backfills `ModelFile.tensorSummary` for the files that existed before scan-time filling, oldest
 * first, then does nothing. Only the files pricing reads precision from get one.
 */
export const fillModelFileTensorSummaryJob = createJob(
  'fill-model-file-tensor-summary',
  '* * * * *',
  async ({ checkIfCanceled }) => {
    const progress =
      (await dbKV.get<BackfillProgress>(BACKFILL_KEY)) ??
      ({ cursor: 0, end: await newestFileId() } satisfies BackfillProgress);
    if (progress.cursor >= progress.end) return { done: true };

    const files = await queuedFilesQuery(progress).execute();
    const result = await fillTensorSummaries(files, readTensorSummary, checkIfCanceled);
    // An outage leaves its files queued, so the cursor waits for them.
    if (!result.outage) {
      const cursor = files.length < BATCH_SIZE ? progress.end : files[files.length - 1].id;
      await dbKV.set(BACKFILL_KEY, { ...progress, cursor });
    }
    return result;
  },
  { lockExpiration: 10 * 60 }
);

async function newestFileId() {
  const { max } = await kyselyWrite
    .selectFrom('ModelFile')
    .select((eb) => eb.fn.max('id').as('max'))
    .executeTakeFirstOrThrow();
  return max ?? 0;
}

/** Scanned files after the cursor, up to the end, that pricing may read precision from. */
export function queuedFilesQuery({ cursor, end }: BackfillProgress) {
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
      'm.type as modelType',
    ])
    .where('mf.id', '>', cursor)
    .where('mf.id', '<=', end)
    .where('mf.tensorSummary', 'is', null)
    .where('mf.scannedAt', 'is not', null)
    .where((eb) =>
      eb.or([
        eb('mf.type', 'in', STANDALONE_WEIGHT_FILE_TYPES),
        eb.and([
          eb('m.type', '=', 'Checkpoint'),
          eb('mf.type', 'in', [...CHECKPOINT_WEIGHT_FILE_TYPES]),
        ]),
      ])
    )
    .orderBy('mf.id', 'asc')
    .limit(BATCH_SIZE);
}

export async function fillTensorSummaries(
  queued: QueuedFile[],
  read: TensorSummaryReader,
  checkIfCanceled: () => void = () => undefined
) {
  // GGUF and other formats carry no precision pricing reads; they are left NULL.
  const files = queued.filter((file) =>
    storesTensorSummary({
      modelType: file.modelType,
      fileType: file.type,
      format: inferTensorMetadataFormat({
        name: file.name,
        metadata: file.metadata as BasicFileMetadata | null,
      }),
    })
  );

  let finished = 0;
  let stored = 0;
  let unreadable = 0;
  const transient: { file: QueuedFile; error: unknown }[] = [];
  const isOutage = () => transient.length >= OUTAGE_MIN_FAILURES && transient.length * 2 > finished;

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
      await storeTensorSummary(file, result);
    }),
    CONCURRENCY
  );

  const outage = isOutage();
  if (!outage) {
    // A host failing on one file at a time: mark it so the cursor can move on, and say it can retry.
    for (const { file, error } of transient)
      await storeTensorSummary(file, { error: tensorReadErrorMessage(error), retryable: true });
  }
  tensorSummaryFillCounter.inc({ result: 'stored' }, stored);
  tensorSummaryFillCounter.inc({ result: 'unreadable' }, unreadable);
  tensorSummaryFillCounter.inc({ result: outage ? 'deferred' : 'retryable' }, transient.length);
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
