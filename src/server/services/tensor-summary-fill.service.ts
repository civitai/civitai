import { fetchTimeoutSignal } from '~/server/utils/fetch-timeout';
import type { TensorSummaryFailure } from '~/server/services/tensor-metadata.service';
import { storeTensorSummary } from '~/server/services/tensor-metadata.service';
import { isDefiniteNotFound, resolveDownloadUrl } from '~/utils/delivery-worker';
import type {
  FetchLike,
  ModelTensorFormat,
  ModelTensorSummary,
} from '~/utils/model-tensor-metadata';
import {
  inferTensorMetadataFormat,
  isTransientTensorReadError,
  ModelFileFetchError,
  parseModelTensorMetadata,
  storesTensorSummary,
} from '~/utils/model-tensor-metadata';

// Kept apart from tensor-metadata.service, which the badge endpoint loads: resolving a download
// URL pulls in the storage clients.

const READ_TIMEOUT_MS = 30_000;

/** What a header read needs to know about a file. */
export type TensorSummaryFile = {
  id: number;
  url: string;
  name: string;
  metadata: unknown;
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
  return readHeaderSummary({ url, format, sizeKB: file.sizeKB });
}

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
  const { tensors, ...summary } = await parseModelTensorMetadata({
    url,
    format,
    fileSizeBytes: sizeKB * 1024,
    // Always estimated: the model's type can change after this read, so the tensor-metadata
    // endpoint decides per request whether to show it.
    estimateVram: true,
    signal: fetchTimeoutSignal(READ_TIMEOUT_MS),
    fetchImpl,
  });
  return summary;
}

export function tensorReadErrorMessage(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/**
 * Stores the summary of a file whose scan just finished, when it is one pricing reads. A host
 * failure leaves the column NULL, for the fill job to pick up.
 */
export async function fillTensorSummaryAfterScan(
  file: TensorSummaryFile & { type: string; modelType: string | null }
) {
  const format = inferTensorMetadataFormat({
    name: file.name,
    metadata: file.metadata as BasicFileMetadata | null,
  });
  if (!storesTensorSummary({ modelType: file.modelType, fileType: file.type, format })) return;

  let result: ModelTensorSummary | TensorSummaryFailure;
  try {
    result = await readTensorSummary(file);
  } catch (error) {
    if (isTransientTensorReadError(error)) return;
    result = { error: tensorReadErrorMessage(error) };
  }
  await storeTensorSummary(file, result);
}
