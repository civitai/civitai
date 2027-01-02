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
/** The scanner counts bytes in whole blocks of this size. */
const CLAM_BLOCK_BYTES = 4 * 1024;
/** The summary prints sizes in MiB to two decimals and counts what it read in whole blocks. */
const CLAM_SUMMARY_ROUNDING_SLACK_BYTES = 0.01 * MIB;

const UNIT_BYTES: Record<string, number> = {
  B: 1,
  KB: 1024,
  KIB: 1024,
  MB: MIB,
  MIB: MIB,
  GB: 1024 * MIB,
  GIB: 1024 * MIB,
};

/** A total from the summary, in bytes: its last line after the summary header, in a known unit. */
const clamSummaryBytes = (output: string, label: string) => {
  const header = output.lastIndexOf('SCAN SUMMARY');
  if (header < 0) return undefined;
  const lines = [
    ...output
      .slice(header)
      .matchAll(new RegExp(`^${label}:\\s*(\\d+(?:\\.\\d+)?)\\s*([A-Za-z]+)\\b`, 'gm')),
  ];
  const line = lines.at(-1);
  const unit = line && UNIT_BYTES[line[2].toUpperCase()];
  return unit ? Number(line[1]) * unit : undefined;
};

const CLAM_FOUND_LINE = /:\s(\S+)\sFOUND\s*$/gm;

/** The signature named on each of the scanner's FOUND lines. */
export const clamSignatures = (text: string | null | undefined) =>
  [...(text ?? '').matchAll(CLAM_FOUND_LINE)].map((match) => match[1]);

/**
 * Whether a scan's summary shows totals, and that it inspected something when it read more than the
 * rounding: what a stored summary can still say when the zip's size is not known.
 */
export function clamInspectedBlob(output: string | null | undefined) {
  if (!output) return false;
  const read = clamSummaryBytes(output, 'Data read');
  const scanned = clamSummaryBytes(output, 'Data scanned');
  if (read === undefined || scanned === undefined) return false;
  return scanned > 0 || read <= CLAM_SUMMARY_ROUNDING_SLACK_BYTES + CLAM_BLOCK_BYTES;
}

/**
 * Whether a scan's summary shows it read all `size` bytes of the blob and inspected what is inside.
 * A scan that skipped content it would not open still reports clean, and only its summary says so.
 */
export function clamReadWholeBlob(output: string | null | undefined, size: unknown) {
  if (typeof size !== 'number' || !output) return false;
  const read = clamSummaryBytes(output, 'Data read');
  const scanned = clamSummaryBytes(output, 'Data scanned');
  if (read === undefined || scanned === undefined) return false;
  const slack = CLAM_SUMMARY_ROUNDING_SLACK_BYTES + CLAM_BLOCK_BYTES;
  if (read < size - slack) return false;
  return scanned > 0 || size <= slack;
}

/** An archiveExtraction step's output: the entries it unpacked, and the ones it would not. */
export type ArchiveExtractionOutput = {
  entries?:
    | {
        size?: number | null;
        mediaType?: string | null;
        blob?: { nsfwLevel?: string | null; blockedReason?: string | null } | null;
      }[]
    | null;
  rejected?: { reason?: string | null }[] | null;
};

export type ExtractionIssue = 'blocked' | 'tooManyFiles' | 'ratingTimedOut';

/** Why an extraction did not fully rate its zip; read from a failed step too, which keeps its output. */
export function extractionIssue(
  step: { status?: string; output?: ArchiveExtractionOutput | null } | undefined
): ExtractionIssue | undefined {
  const reasons = new Set(step?.output?.rejected?.map((entry) => entry?.reason));
  if (reasons.has('blocked') || step?.output?.entries?.some((entry) => entry.blob?.blockedReason))
    return 'blocked';
  if (reasons.has('limitExceeded')) return 'tooManyFiles';
  const unrated = step?.output?.entries?.some(
    (entry) => entry.mediaType !== 'text' && !entry.blob?.nsfwLevel
  );
  return step?.status === 'failed' && unrated ? 'ratingTimedOut' : undefined;
}

/** The uncompressed bytes of the entries an extraction unpacked; undefined when one has no size. */
export function extractedEntryBytes(extraction: ArchiveExtractionOutput) {
  let total = 0;
  for (const entry of extraction.entries ?? []) {
    if (typeof entry.size !== 'number' || !(entry.size >= 0)) return undefined;
    total += entry.size;
  }
  return total;
}

/**
 * Whether a scan inspected at least as many bytes as the zip's entries hold, by the zip's finished
 * extraction, within the summary's rounding and block counting. A missing extraction, one that
 * rejected an entry as too large, or one that listed `maxEntries` entries fails it: an extraction
 * that reached its cap may not have listed them all, so its bytes cannot prove coverage.
 */
export function clamScannedEveryEntry(
  output: string | null | undefined,
  extraction: ArchiveExtractionOutput | undefined,
  maxEntries: number
) {
  if (!extraction || !output) return false;
  if (extraction.rejected?.some((entry) => entry?.reason === 'tooLarge')) return false;
  const entries = extraction.entries?.length ?? 0;
  if (entries >= maxEntries) return false;
  const entryBytes = extractedEntryBytes(extraction);
  const scanned = clamSummaryBytes(output, 'Data scanned');
  if (entryBytes === undefined || scanned === undefined) return false;
  // Each entry, and the zip, is counted in whole blocks.
  const slack = CLAM_SUMMARY_ROUNDING_SLACK_BYTES + CLAM_BLOCK_BYTES * (entries + 1);
  return scanned >= entryBytes - slack;
}
