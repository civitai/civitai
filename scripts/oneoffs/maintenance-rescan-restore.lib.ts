import { createHash } from 'crypto';
import { ModelHashType } from '~/shared/utils/prisma/enums';

/** A file's scan fields and hashes, as maintenance-rescan.ts writes them to its snapshot. */
export type SavedRow = {
  id: number;
  url: string;
  virusScanResult: string;
  virusScanMessage: string | null;
  pickleScanResult: string;
  pickleScanMessage: string | null;
  scannedAt: string | null;
  scanRequestedAt: string | null;
  headerData: unknown;
  rawScanResult: unknown;
  hashes: { type: string; hash: string }[];
};
export type SavedLine = { fileId: number; at: string; row: SavedRow | null };

/** Each file's first line with a row: its state before the first run. */
export function readSnapshot(text: string) {
  const first = new Map<number, SavedLine>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line) as Partial<SavedLine>;
    if (typeof parsed.fileId !== 'number') continue;
    if ('row' in parsed && !first.has(parsed.fileId)) first.set(parsed.fileId, parsed as SavedLine);
  }
  return first;
}

const VERDICTS = ['Pending', 'Success', 'Danger', 'Error'];
const isJsonColumn = (v: unknown) => v === null || (typeof v === 'object' && v !== undefined);
const isTextOrNull = (v: unknown) => v === null || typeof v === 'string';
const isTimeOrNull = (v: unknown) => {
  if (!isTextOrNull(v)) return false;
  try {
    utcIso(v as string | null);
    return true;
  } catch {
    return false;
  }
};

/** Why a saved row can't be written back as it is: a missing key would otherwise write NULL. */
export function savedRowProblem(row: Record<string, unknown>) {
  if (typeof row.url !== 'string') return 'url';
  for (const key of ['virusScanResult', 'pickleScanResult'])
    if (!VERDICTS.includes(row[key] as string)) return key;
  for (const key of ['virusScanMessage', 'pickleScanMessage'])
    if (!isTextOrNull(row[key])) return key;
  // An unparseable time would throw in the fingerprint and stop the whole run, not refuse one file.
  if (!isTimeOrNull(row.scannedAt)) return 'scannedAt';
  if (row.scanRequestedAt !== undefined && !isTimeOrNull(row.scanRequestedAt))
    return 'scanRequestedAt';
  for (const key of ['headerData', 'rawScanResult']) if (!isJsonColumn(row[key])) return key;
  const hashes = row.hashes;
  const types: string[] = Array.isArray(hashes) ? hashes.map((h) => h?.type) : [];
  // An unknown or repeated type would fail the insert mid-run instead of refusing this one file.
  if (
    !Array.isArray(hashes) ||
    hashes.some((h) => typeof h?.hash !== 'string') ||
    types.some((t) => !(Object.values(ModelHashType) as string[]).includes(t)) ||
    new Set(types).size !== types.length
  )
    return 'hashes';
}

/**
 * A dry-run warning for a file scanned again after the rescan's result was recorded. A field
 * edited by hand leaves no timestamp, so the dry run's current values are the only sign of that.
 */
export function laterScanWarning(scannedAt: string | null, resultRecordedAt: Date | null) {
  if (!resultRecordedAt) return 'no recorded result time: compare the current fields by hand';
  // The rescan's own write stamps scannedAt just before its result is recorded.
  if (scannedAt && new Date(scannedAt).getTime() > resultRecordedAt.getTime() + 60_000)
    return 'scanned again after the rescan recorded its result';
}

/** A timestamp exported without a zone is UTC, as Prisma stores it. */
export function utcIso(value: string | Date | null | undefined) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value}Z`).toISOString();
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])])
    );
  return value;
}

const normalized = (row: SavedRow) => ({
  ...row,
  scannedAt: utcIso(row.scannedAt),
  scanRequestedAt: utcIso(row.scanRequestedAt),
  hashes: [...row.hashes].sort((a, b) => a.type.localeCompare(b.type)),
});

/**
 * Ties a restore to what its dry run showed: changes when any field of the file's current row
 * changes, and when the row to be written back does. `noResultOk` is bound in too, so --execute
 * cannot add an override the dry run did not show.
 */
export function restoreFingerprint(current: SavedRow, saved: SavedRow, noResultOk = false) {
  const input = { current: normalized(current), saved: normalized(saved) };
  return createHash('sha256')
    .update(JSON.stringify(canonical(noResultOk ? { ...input, noResultOk } : input)))
    .digest('hex')
    .slice(0, 16);
}

/** Why a file must not be restored from its saved line, before looking at what changed since. */
export function restoreRefusal(saved: SavedLine | undefined, current: SavedRow | undefined) {
  if (!saved) return 'no line for this file in the snapshot';
  if (!saved.row) return 'the snapshot line has no row';
  const problem = savedRowProblem(saved.row);
  if (problem) return `the snapshot row's ${problem} is missing or not the stored type`;
  if (!current) return 'file not found';
  if (current.url !== saved.row.url) return 'url changed since the snapshot';
}

/** --expect=fileId:fingerprint,… as the dry run prints it. */
export function parseExpect(value: string | undefined) {
  const expected = new Map<number, string>();
  for (const pair of (value ?? '').split(',').filter(Boolean)) {
    const [id, fingerprint] = pair.split(':');
    if (!/^\d+$/.test(id) || !/^[0-9a-f]{16}$/.test(fingerprint ?? ''))
      throw new Error(`--expect entry "${pair}" is not fileId:fingerprint`);
    expected.set(Number(id), fingerprint);
  }
  return expected;
}
