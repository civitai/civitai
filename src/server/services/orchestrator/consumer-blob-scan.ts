import { systemOrchestratorFetch } from '~/server/services/orchestrator/system-token';

/** The AIR a scan step takes for a consumer blob. */
export const blobAir = (blobId: string) => `urn:air:other:other:orchestrator:blob@${blobId}`;

/**
 * Streams bytes to the orchestrator as a consumer blob owned by the service account, and returns
 * its id. The orchestrator offers no way to delete the blob; it expires on its own.
 */
export async function uploadConsumerBlob({
  body,
  size,
  timeoutMs,
}: {
  body: ReadableStream;
  size: number;
  timeoutMs: number;
}) {
  const response = await systemOrchestratorFetch('/v2/consumer/blobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
    body,
    duplex: 'half',
    timeoutMs,
  } as Parameters<typeof systemOrchestratorFetch>[1]);
  if (!response.ok) throw new Error(`Blob upload failed: ${response.status}`);
  const { id } = (await response.json()) as { id?: string };
  if (!id) throw new Error('Blob upload returned no id');
  return id;
}

/**
 * How many files a virus scan says it read: scannedFileCount when reported, else the count in the
 * scanner's summary line. Zero when it says neither. A clean scan that read nothing has not cleared
 * the file.
 */
export function clamFilesScanned(clam: {
  scannedFileCount?: number | null;
  output?: string | null;
}) {
  if (typeof clam.scannedFileCount === 'number') return clam.scannedFileCount;
  const summary = /^Scanned files:\s*(\d+)\s*$/m.exec(clam.output ?? '');
  return summary ? Number(summary[1]) : 0;
}

const MIB = 1024 * 1024;
/** The summary prints sizes in MiB to two decimals and counts what it read in whole 4 KiB blocks. */
const CLAM_SUMMARY_ROUNDING_SLACK_BYTES = 0.01 * MIB;

const clamSummaryBytes = (output: string, label: string) => {
  const line = new RegExp(`^${label}:\\s*(\\d+(?:\\.\\d+)?) MB\\b`, 'm').exec(output);
  return line ? Number(line[1]) * MIB : undefined;
};

/**
 * Whether a scan's summary shows it read all `size` bytes of the blob and inspected what is inside.
 * A scan that skipped content it would not open still reports clean, and only its summary says so.
 */
export function clamReadWholeBlob(output: string | null | undefined, size: unknown) {
  if (typeof size !== 'number' || !output) return false;
  const read = clamSummaryBytes(output, 'Data read');
  const scanned = clamSummaryBytes(output, 'Data scanned');
  if (read === undefined || scanned === undefined) return false;
  if (read < size - CLAM_SUMMARY_ROUNDING_SLACK_BYTES) return false;
  return scanned > 0 || size <= CLAM_SUMMARY_ROUNDING_SLACK_BYTES;
}
