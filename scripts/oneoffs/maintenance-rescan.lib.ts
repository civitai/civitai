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

/** The --resubmit file: a JSON array of the file ids to send again although they were sent before. */
export const parseResubmit = (text: string) =>
  new Set(positiveIds(JSON.parse(text), 'resubmit file', 'the list'));

/**
 * The files a past run on this snapshot file may have started a scan for. A snapshot line is written
 * before its submit, so it counts by itself, and only a later notStarted line takes it back.
 * `resubmitted` are those already sent again for --resubmit, which a restart must not send once more.
 */
export function parseLedger(text: string) {
  const sent = new Set<number>();
  const resubmitted = new Set<number>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as { fileId: number; resubmit?: true; notStarted?: string };
    if (entry.notStarted !== undefined) {
      sent.delete(entry.fileId);
      resubmitted.delete(entry.fileId);
      continue;
    }
    sent.add(entry.fileId);
    if (entry.resubmit) resubmitted.add(entry.fileId);
  }
  return { sent, resubmitted };
}

/**
 * Which files to send. With a --resubmit list only the listed files are sent, so every other result
 * keeps counting and the limits hold. A result for a file this snapshot file never sent is from
 * another run: it is `earlier`, not counted as this run's, and its file is not sent unless listed.
 */
export function planSends<T extends { id: number }>(
  files: T[],
  recorded: (string | null)[],
  ledger: ReturnType<typeof parseLedger>,
  resubmit?: ReadonlySet<number>
) {
  const earlier: Record<number, string> = {};
  files.forEach((file, i) => {
    const result = recorded[i];
    if (result && !ledger.sent.has(file.id) && !resubmit?.has(file.id)) earlier[file.id] = result;
  });
  const pending = files.filter((file) =>
    resubmit
      ? resubmit.has(file.id) && !ledger.resubmitted.has(file.id)
      : !ledger.sent.has(file.id) && !earlier[file.id]
  );
  const again = new Set(resubmit ? pending.map((file) => file.id) : []);
  // A file to send again starts over, so its old result does not count.
  const alreadySent = [...ledger.sent].filter((id) => !again.has(id));
  return { pending, earlier, again, alreadySent };
}

/** Why the input cannot be sent as it is. Leaving files out quietly would make the run look complete. */
export function inputProblems(found: {
  unread: number;
  notFound: number;
  ineligible: Record<string, number>;
  officialMatches: number[];
  earlier: Record<number, string>;
  resubmitUnknown: number[];
}) {
  const problems: string[] = [];
  if (found.unread) problems.push(`${found.unread} files the hash step could not read`);
  if (found.notFound) problems.push(`${found.notFound} files matching no row`);
  for (const [reason, count] of Object.entries(found.ineligible))
    problems.push(`${count} files left out: ${reason}`);
  if (found.officialMatches.length)
    problems.push(`files with the bytes of an official file: ${found.officialMatches.join(', ')}`);
  if (Object.keys(found.earlier).length)
    problems.push(
      `files with a result from another run, not in --resubmit: ${JSON.stringify(found.earlier)}`
    );
  if (found.resubmitUnknown.length)
    problems.push(`--resubmit ids not in the run: ${found.resubmitUnknown.join(', ')}`);
  return problems;
}

/** 0 only when the run went to its end and every scan came back with a verdict or was kept as it was. */
export function exitCode(run: {
  stopped?: string;
  notStarted: unknown[];
  results: Record<string, number>;
}) {
  const unfinished = ['in-flight', 'failed', 'mismatch', 'url-changed'];
  const bad = run.stopped || run.notStarted.length || unfinished.some((key) => run.results[key]);
  return bad ? 2 : 0;
}

/** Thrown before a submit when the file must not be sent any more. */
export class ScanNotStarted extends Error {}

/**
 * Whether a failed submit surely started no scan: it was held back here, the file is absent, which is
 * found before anything is sent, or the orchestrator refused the request. Any other error may have
 * come after the start.
 */
export function didNotStart(e: unknown) {
  if (e instanceof ScanNotStarted) return true;
  const { code, status } = (e ?? {}) as { code?: unknown; status?: unknown };
  if (code === 'not-found') return true;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408;
}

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
