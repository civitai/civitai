/** Pure parts of maintenance-rescan.ts and maintenance-rescan-hash.ts, kept apart so they test without a database. */

export const LORA_FAMILY_MODEL_TYPES = ['LORA', 'LoCon', 'DoRA'];

export type Hold = { versionIds: number[]; fileIds: number[] };
export type Expected = { fileId: number; sha256: string };

const positiveIds = (value: unknown, source: string, name: string) => {
  if (!Array.isArray(value) || value.some((id) => !Number.isInteger(id) || id <= 0))
    throw new Error(`${source}: ${name} must be an array of positive ids`);
  return value as number[];
};

/** The hold file: {versionIds, fileIds}. Both keys are required, so a typo cannot read as "hold nothing". */
export function parseHold(text: string): Hold {
  const json = JSON.parse(text) as Record<string, unknown>;
  return {
    versionIds: positiveIds(json?.versionIds, 'hold file', 'versionIds'),
    fileIds: positiveIds(json?.fileIds, 'hold file', 'fileIds'),
  };
}

/**
 * The hash step's JSONL output: one {fileId, sha256} per line, or {fileId, error} for a file it could
 * not read, which is skipped. A file listed twice keeps its last line, so a re-read wins.
 */
export function parseExpected(text: string) {
  const byFile = new Map<number, string>();
  let unread = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line) as { fileId?: unknown; sha256?: unknown; error?: unknown };
    if (!Number.isInteger(row.fileId) || (row.fileId as number) <= 0)
      throw new Error(`input: bad fileId in ${line}`);
    const fileId = row.fileId as number;
    if (row.error !== undefined) {
      byFile.delete(fileId);
      unread++;
      continue;
    }
    if (typeof row.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(row.sha256))
      throw new Error(`input: bad sha256 for file ${fileId}`);
    byFile.set(fileId, row.sha256.toLowerCase());
  }
  const expected: Expected[] = [...byFile].map(([fileId, sha256]) => ({ fileId, sha256 }));
  return { expected, unread };
}

/** Splits off the held file ids, by id alone. A held version's files are excluded in the query. */
export function withoutHeldFiles<T extends { fileId: number }>(rows: T[], hold: Hold) {
  const held = new Set(hold.fileIds);
  const kept = rows.filter((row) => !held.has(row.fileId));
  return { kept, held: rows.length - kept.length };
}

export type RunFile = {
  id: number;
  type: string;
  exists: boolean | null;
  modelType: string;
  versionStatus: string;
  modelStatus: string;
};

/** The --any-type file: a JSON array of the file ids accepted whatever their file or model type. */
export const parseAnyType = (text: string) =>
  new Set(positiveIds(JSON.parse(text), 'any-type file', 'the list'));

/** The --unpublished file: a JSON array of the file ids that may be on an unpublished version. */
export const parseUnpublished = (text: string) =>
  new Set(positiveIds(JSON.parse(text), 'unpublished file', 'the list'));

/**
 * Why a file of the input is not rescanned, or undefined when it is. An id in `anyType` skips the
 * type limits only. Training Data stays refused: it has its own scan, which this one cannot replace.
 */
export function ineligibleReason(file: RunFile, anyType: ReadonlySet<number> = new Set()) {
  if (anyType.has(file.id)) {
    if (file.type === 'Training Data') return 'training data';
  } else {
    if (file.type !== 'Model') return 'not a Model file';
    if (!LORA_FAMILY_MODEL_TYPES.includes(file.modelType)) return 'not a LoRA-family model';
  }
  if (file.exists === false) return 'marked missing';
  return undefined;
}

/** The versions or models of the run that are no longer published, leaving out the files in `allowed`. */
export function unpublishedIn(
  files: {
    id: number;
    modelVersionId: number;
    modelId: number;
    versionStatus: string;
    modelStatus: string;
  }[],
  allowed: ReadonlySet<number> = new Set()
) {
  const out = new Set<string>();
  for (const f of files) {
    if (allowed.has(f.id)) continue;
    if (f.versionStatus !== 'Published')
      out.add(`version ${f.modelVersionId} is ${f.versionStatus}`);
    if (f.modelStatus !== 'Published') out.add(`model ${f.modelId} is ${f.modelStatus}`);
  }
  return [...out];
}

/** Counts the results the save path recorded, with files that have none counted as in flight, and
 *  the minor and real-person flags a result carries (`written+minor`) as `minor-flagged` / `poi-flagged`. */
export function countResults(results: (string | null)[]) {
  const counts: Record<string, number> = {};
  const add = (key: string) => (counts[key] = (counts[key] ?? 0) + 1);
  for (const result of results) {
    const [base, ...flags] = (result ?? 'in-flight').split('+');
    add(base);
    for (const flag of flags) add(`${flag}-flagged`);
  }
  return counts;
}

const badResults = (counts: Record<string, number>, submitFailures: number) =>
  (counts.mismatch ?? 0) + (counts['url-changed'] ?? 0) + (counts.failed ?? 0) + submitFailures;

// A run of Danger, Error or Pending verdicts on published files looks like a scanner fault. Minor
// and POI flags count too: each flags a creator's model, so a bad hash list must stop for a human.
const flaggedResults = (counts: Record<string, number>) =>
  (counts.danger ?? 0) +
  (counts.error ?? 0) +
  (counts.pending ?? 0) +
  (counts['minor-flagged'] ?? 0) +
  (counts['poi-flagged'] ?? 0);

/** Whether one more scan may start. The scans still in flight count as if all came back bad, so the
 *  run can never have more than one result over a limit, whatever is still running. */
export function mayStart({
  counts,
  submitFailures,
  maxFailures,
  maxFlagged,
}: {
  counts: Record<string, number>;
  submitFailures: number;
  maxFailures: number;
  maxFlagged: number;
}) {
  const open = counts['in-flight'] ?? 0;
  return (
    flaggedResults(counts) + open <= maxFlagged &&
    badResults(counts, submitFailures) + open <= maxFailures
  );
}

/** Why the run must stop submitting, or undefined to go on. */
export function stopReason({
  unpublished,
  counts,
  submitFailures,
  maxFailures,
  maxFlagged,
}: {
  unpublished: string[];
  counts: Record<string, number>;
  submitFailures: number;
  maxFailures: number;
  maxFlagged: number;
}) {
  if (unpublished.length) return `unpublished during the run: ${unpublished.join('; ')}`;
  const bad = badResults(counts, submitFailures);
  if (bad > maxFailures)
    return `${bad} mismatches and failures, over --max-failures=${maxFailures}`;
  const flagged = flaggedResults(counts);
  if (flagged > maxFlagged)
    return `${flagged} Danger, Error, Pending, minor or POI flags, over --max-flagged=${maxFlagged}`;
  return undefined;
}
