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
  // The read is counted in whole blocks.
  const slack = CLAM_SUMMARY_ROUNDING_SLACK_BYTES + CLAM_BLOCK_BYTES;
  if (read < size - slack) return false;
  return scanned > 0 || size <= slack;
}

/** An archiveExtraction step's output: the entries it unpacked, and the ones it would not. */
export type ArchiveExtractionOutput = {
  entries?: { size?: number | null }[] | null;
  rejected?: { reason?: string | null }[] | null;
};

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
 * extraction. A missing extraction proves nothing, nor does one that rejected an entry as too large:
 * that entry is in no sum, and the scanner's own size limit may have skipped it too.
 *
 * Neither check sees every skip. The scanner also counts the zip's own bytes, so the sum catches only
 * a skipped entry about as large as the rest of the archive; a tighter bound would hold datasets the
 * scanner legitimately counts less for (it does not rescan a byte-identical entry). Other rejections
 * (over the entry cap, a type or path it won't unpack) are not held: they are routine in datasets, and
 * the cap's reason can't be told apart from the extraction's own limits. What closes the rest is the
 * scanner reporting the entries its limits skip, which marks the scan unverified; zips cleared before
 * it does are rescanned.
 */
export function clamScannedEveryEntry(
  output: string | null | undefined,
  extraction: ArchiveExtractionOutput | undefined
) {
  if (!extraction || !output) return false;
  if (extraction.rejected?.some((entry) => entry?.reason === 'tooLarge')) return false;
  const entryBytes = extractedEntryBytes(extraction);
  const scanned = clamSummaryBytes(output, 'Data scanned');
  if (entryBytes === undefined || scanned === undefined) return false;
  const entries = extraction.entries?.length ?? 0;
  // Each entry, and the zip, is counted in whole blocks.
  const slack = CLAM_SUMMARY_ROUNDING_SLACK_BYTES + CLAM_BLOCK_BYTES * (entries + 1);
  return scanned >= entryBytes - slack;
}
