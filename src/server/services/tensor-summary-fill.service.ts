import { logToAxiom } from '~/server/logging/client';
import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import { readTorchPickleTensors } from '~/server/utils/torch-pickle';
import type {
  RetryMarker,
  StoredTensorSummary,
  TensorSummaryFailure,
} from '~/server/services/tensor-metadata.service';
import { readRetryMarker, storeTensorSummary } from '~/server/services/tensor-metadata.service';
import { isDefiniteNotFound, resolveDownloadUrl } from '~/utils/delivery-worker';
import type {
  FetchLike,
  ModelTensorFormat,
  ModelTensorSummary,
} from '~/utils/model-tensor-metadata';
import {
  analyzeModelTensors,
  isTransientTensorReadError,
  ModelFileFetchError,
  parseModelTensorMetadata,
  storesTensorSummary,
  summaryFormat,
} from '~/utils/model-tensor-metadata';

// Kept apart from tensor-metadata.service, which the badge endpoint loads: resolving a download
// URL pulls in the storage clients.

const READ_TIMEOUT_MS = 30_000;
// After this many failed reads the file is stored as host-failed.
const MAX_READ_ATTEMPTS = 5;
const RETRY_DELAY_MS = 60 * 60 * 1000;
// Outage pushbacks a file takes before one counts as an attempt: files that keep failing in a way
// that looks like an outage still reach hostFailed.
const MAX_POSTPONEMENTS = 24;
// The summary comes from the uploader's own header and is stored durably, so it is bounded.
const MAX_SUMMARY_BYTES = 8 * 1024;
// Reads started by scan webhooks at once on a pod; past it a file is left due for the fill job.
const MAX_INLINE_READS = 10;
let inlineReads = 0;

/** What a header read needs to know about a file. */
export type TensorSummaryFile = {
  id: number;
  url: string;
  name: string;
  metadata: unknown;
  modelType: string | null;
  sizeKB: number;
  dataPurged: boolean;
  replacedAt: Date | null;
  scannedAt: Date | null;
};

/**
 * Reads a file's header and returns its summary. Throws when there is none; the error says whether
 * the host or the file was at fault (`isTransientTensorReadError`).
 */
export async function readTensorSummary(file: TensorSummaryFile): Promise<ModelTensorSummary> {
  const format = fileSummaryFormat(file);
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
  const summary = await readHeaderSummary({ url, format, sizeKB: file.sizeKB });
  if (format === 'PickleTensor')
    logToAxiom({
      type: 'info',
      name: 'tensor-summary-pickle',
      message: 'pickle upscaler read',
      fileId: file.id,
      payload: {
        upscalerArchitecture: summary.upscalerArchitecture ?? null,
        precision: summary.precision,
      },
    });
  return summary;
}

const fileSummaryFormat = (file: TensorSummaryFile) =>
  summaryFormat({
    modelType: file.modelType,
    name: file.name,
    metadata: file.metadata as BasicFileMetadata | null,
  });

/** Only a resolver that says the bytes are gone is final; anything else may answer next time. */
export function resolveFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return new ModelFileFetchError(message, isDefiniteNotFound(error) ? 404 : undefined);
}

/** The header's summary, without the per-tensor list. */
export async function readHeaderSummary({
  url,
  format,
  sizeKB,
  fetchImpl,
}: {
  url: string;
  format: ModelTensorFormat;
  sizeKB: number;
  fetchImpl?: FetchLike;
}): Promise<ModelTensorSummary> {
  const signal = fetchTimeoutSignal(READ_TIMEOUT_MS);
  const { tensors, ...summary } =
    format === 'PickleTensor'
      ? analyzeModelTensors(
          format,
          await readTorchPickleTensors({ url, signal, fetchImpl }),
          // The tensor viewer never shows a pickle.
          { estimateVram: false }
        )
      : await parseModelTensorMetadata({
          url,
          format,
          fileSizeBytes: sizeKB * 1024,
          // Always estimated: the model's type can change after this read, so the tensor-metadata
          // endpoint decides per request whether to show it.
          estimateVram: true,
          signal,
          fetchImpl,
        });
  if (JSON.stringify(summary).length > MAX_SUMMARY_BYTES)
    throw new Error('header summary too large');
  return summary;
}

export function tensorReadErrorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

const retryAt = () => new Date(Date.now() + RETRY_DELAY_MS).toISOString();

/** The same retry marker pushed back, until it has been pushed back MAX_POSTPONEMENTS times. */
export function postponed(error: unknown, marker: RetryMarker): TensorSummaryFailure {
  const postponements = (marker.postponements ?? 0) + 1;
  if (postponements >= MAX_POSTPONEMENTS) return hostFailure(error, marker);
  const { version: _version, ...failure } = marker;
  return { ...failure, postponements, retryAt: retryAt() };
}

/** A host failure: retryable until the file has used its attempts. */
export function hostFailure(error: unknown, previous: unknown): TensorSummaryFailure {
  const attempts = (readRetryMarker(previous)?.attempts ?? 0) + 1;
  const message = tensorReadErrorMessage(error);
  if (attempts >= MAX_READ_ATTEMPTS) return { error: message, hostFailed: true };
  return { error: message, retryable: true, attempts, retryAt: retryAt() };
}

/**
 * Reads and stores the summary of one file, when it is one pricing reads: after its scan finishes,
 * or when a replaced file is restored. A retry marker goes on first, so a read cut short (a host
 * failure, or the process stopping) leaves the file for the fill job to retry.
 */
export async function fillTensorSummary(file: TensorSummaryFile & { type: string }) {
  const format = fileSummaryFormat(file);
  if (!storesTensorSummary({ modelType: file.modelType, fileType: file.type, format })) return;

  // A pickle is never parsed inline (scan webhook or restore); only the fill job reads it.
  const busy = inlineReads >= MAX_INLINE_READS || format === 'PickleTensor';
  const pending: StoredTensorSummary | null = await storeTensorSummary(file, {
    error: 'not read yet',
    retryable: true,
    attempts: 0,
    retryAt: busy ? new Date().toISOString() : retryAt(),
  });
  if (!pending || busy) return;

  inlineReads++;
  let result: ModelTensorSummary | TensorSummaryFailure;
  try {
    result = await readTensorSummary(file);
  } catch (error) {
    result = isTransientTensorReadError(error)
      ? hostFailure(error, pending)
      : { error: tensorReadErrorMessage(error) };
  } finally {
    inlineReads--;
  }
  await storeTensorSummary(file, result, pending);
}
