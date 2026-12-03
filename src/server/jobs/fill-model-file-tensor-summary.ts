import { kyselyWrite } from '~/server/db/kyselyDb';
import { logToAxiom, safeError } from '~/server/logging/client';
import { registerCounterWithLabels } from '~/server/prom/client';
import type { TensorSummaryFailure } from '~/server/services/tensor-metadata.service';
import { storeTensorSummary } from '~/server/services/tensor-metadata.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { isDefiniteNotFound, resolveDownloadUrl } from '~/utils/delivery-worker';
import type { ModelTensorSummary } from '~/utils/model-tensor-metadata';
import {
  CHECKPOINT_WEIGHT_FILE_TYPES,
  inferTensorMetadataFormat,
  isTransientTensorReadError,
  ModelFileFetchError,
  parseModelTensorMetadata,
  supportsTensorVramEstimate,
} from '~/utils/model-tensor-metadata';
import { createJob } from './job';

// At most ten rounds of reads, each limited to 30 seconds, keeps a run well inside its lock.
const BATCH_SIZE = 200;
const CONCURRENCY = 20;
const READ_TIMEOUT_MS = 30_000;
// A run stops once at least this many reads have failed transiently and they are most of the reads
// so far: the host is down, and the files are left for a later run instead of being marked.
const OUTAGE_MIN_FAILURES = 10;

/**
 * Files per outcome. A run that hits a host outage or stores bad markers still finishes without
 * an error, so `stored` stalling or `unreadable` climbing is the only sign. `deferred` counts files
 * an outage left queued.
 */
export const tensorSummaryFillCounter = registerCounterWithLabels({
  name: 'tensor_summary_fill_files_total',
  help: 'Files the fill-model-file-tensor-summary job read, by outcome',
  labelNames: ['result'] as const,
});

type QueuedFile = Awaited<ReturnType<typeof getQueuedFiles>>[number];
export type TensorSummaryReader = (file: QueuedFile) => Promise<ModelTensorSummary>;

/**
 * Writes `ModelFile.tensorSummary` for scanned weight files that have none, newest first. A file
 * gets a summary or the reason it has none, so the partial index
 * `ModelFile_tensorSummary_pending_idx` holds only files still to read; files a host outage stopped
 * stay in it for the next run.
 */
export const fillModelFileTensorSummaryJob = createJob(
  'fill-model-file-tensor-summary',
  '* * * * *',
  async ({ checkIfCanceled }) =>
    fillTensorSummaries(await getQueuedFiles(), readTensorSummary, checkIfCanceled),
  { lockExpiration: 10 * 60 }
);

function getQueuedFiles() {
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
      'm.type as modelType',
    ])
    .where('mf.tensorSummary', 'is', null)
    .where('mf.type', 'in', [...CHECKPOINT_WEIGHT_FILE_TYPES])
    .where('mf.scannedAt', 'is not', null)
    .orderBy('mf.id', 'desc')
    .limit(BATCH_SIZE)
    .execute();
}

export async function readTensorSummary(file: QueuedFile): Promise<ModelTensorSummary> {
  const format = inferTensorMetadataFormat({
    name: file.name,
    metadata: file.metadata as BasicFileMetadata | null,
  });
  if (!format) throw new Error('unsupported format');
  if (file.dataPurged || file.replacedAt) throw new Error('file no longer stored');

  let url: string;
  try {
    ({ url } = await resolveDownloadUrl(file.id, file.url, file.name, {
      caller: 'tensor-summary',
      actor: 'internal',
    }));
  } catch (error) {
    throw resolveFailure(error);
  }

  const { tensors, ...summary } = await parseModelTensorMetadata({
    url,
    format,
    fileSizeBytes: file.sizeKB * 1024,
    estimateVram: supportsTensorVramEstimate({ modelType: file.modelType, fileType: file.type }),
    signal: fetchTimeoutSignal(READ_TIMEOUT_MS),
  });
  return summary;
}

/** Only a resolver that says the bytes are gone is final; anything else may answer next time. */
export function resolveFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return new ModelFileFetchError(message, isDefiniteNotFound(error) ? 404 : undefined);
}

export async function fillTensorSummaries(
  files: QueuedFile[],
  read: TensorSummaryReader,
  checkIfCanceled: () => void = () => undefined
) {
  let finished = 0;
  let stored = 0;
  let unreadable = 0;
  const transient: { id: number; error: unknown }[] = [];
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
          transient.push({ id: file.id, error });
          return;
        }
        result = { error: errorMessage(error) };
        unreadable++;
      } finally {
        finished++;
      }
      await storeTensorSummary(file.id, result);
    }),
    CONCURRENCY
  );

  const outage = isOutage();
  if (!outage) {
    // A host failing on one file at a time: mark it so it leaves the queue, and say it can retry.
    for (const { id, error } of transient)
      await storeTensorSummary(id, { error: errorMessage(error), retryable: true });
  }
  tensorSummaryFillCounter.inc({ result: 'stored' }, stored);
  tensorSummaryFillCounter.inc({ result: 'unreadable' }, unreadable);
  tensorSummaryFillCounter.inc({ result: outage ? 'deferred' : 'retryable' }, transient.length);
  if (transient.length) {
    logToAxiom({
      type: 'warning',
      ...safeError(transient[0].error),
      name: 'fill-model-file-tensor-summary',
      payload: { outage, transientFailures: transient.length, fileIds: transient.map((t) => t.id) },
    });
  }

  return { read: files.length, stored, unreadable, transient: transient.length, outage };
}

function errorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}
