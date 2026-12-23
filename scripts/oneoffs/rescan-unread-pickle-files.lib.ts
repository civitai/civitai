import type { Hold } from './maintenance-rescan.lib';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';

/** The ids a run is narrowed to: none, or files, or versions, never both. */
export function idFilter(fileIdsArg?: string, versionIdsArg?: string) {
  if (fileIdsArg && versionIdsArg) throw new Error('Pass --file-ids or --version-ids, not both');
  const parse = (name: string, value: string) => {
    const ids = value.split(',').map(Number);
    if (!ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0))
      throw new Error(`--${name} must be a comma-separated list of positive ids`);
    return [...new Set(ids)];
  };
  if (fileIdsArg) return { fileIds: parse('file-ids', fileIdsArg) };
  if (versionIdsArg) return { versionIds: parse('version-ids', versionIdsArg) };
  return {};
}

/** The files of the asked versions, and every asked version that has none of them. */
export function expandVersions(
  versionIds: number[],
  files: { id: number; modelVersionId: number }[]
) {
  const withFiles = new Set(files.map((f) => f.modelVersionId));
  return {
    fileIds: files.filter((f) => versionIds.includes(f.modelVersionId)).map((f) => f.id),
    versionsWithoutFiles: versionIds.filter((id) => !withFiles.has(id)),
  };
}

/** The only names a run submits: formats a pickle loader opens. */
const PICKLE_NAME = /\.(pt|ckpt|bin|pth)$/i;
const isPickleName = (name: string) => PICKLE_NAME.test(name);
const ZIP_NAME = /\.zip$/i;

/** The .zip files among `rows`, grouped by the pickle result they are being rescanned over. */
export function zipsByPriorResult(rows: { id: number; name: string; priorResult: string }[]) {
  const groups: Record<string, number[]> = {};
  for (const r of rows) if (ZIP_NAME.test(r.name)) (groups[r.priorResult] ??= []).push(r.id);
  return groups;
}

/** --include-zip, which only an explicit file id list may use. */
export function includeZipOption(args: string[], fileIds: number[] | undefined) {
  if (!args.includes('--include-zip')) return false;
  if (!fileIds?.length) throw new Error('--include-zip needs --files or --file-ids');
  return true;
}

/** The --files list: a JSON array of positive ids, in the order the run submits them. */
export function parseFileList(text: string) {
  const ids = JSON.parse(text) as unknown;
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !Number.isInteger(id) || id <= 0))
    throw new Error('--files must hold a non-empty JSON array of positive ids');
  return [...new Set(ids as number[])];
}

/** One ledger line. The `before` line is written before the submit, the outcome line after it. */
export type LedgerLine =
  | { fileId: number; at: string; before: FileState }
  | { fileId: number; acceptedAt: string }
  | { fileId: number; submitError: string };
export type FileState = {
  pickle: string;
  virus: string;
  /** md5 of rawScanResult: any written result replaces it. */
  raw: string | null;
  /** The stored scan is an orchestrator one that read nothing in the file. */
  unread: boolean;
  scanRequestedAt: string | null;
};
export type LedgerEntry = {
  at: string;
  before: FileState;
  acceptedAt?: string;
  submitError?: string;
};

/** Every file the ledger names, sent or not: a submit that threw may still have made a workflow. */
export function readLedgerText(text: string) {
  const entries = new Map<number, LedgerEntry>();
  for (const line of text.split('\n'))
    if (line.trim()) addLedgerLine(entries, JSON.parse(line) as LedgerLine);
  return entries;
}

/** Adds one line to the entries, as read from the file or as the running script writes it. */
export function addLedgerLine(entries: Map<number, LedgerEntry>, line: LedgerLine) {
  if ('before' in line) return void entries.set(line.fileId, { at: line.at, before: line.before });
  const known = entries.get(line.fileId);
  if (!known) throw new Error(`ledger: an outcome for file ${line.fileId} with no before line`);
  const { fileId: _, ...outcome } = line;
  Object.assign(known, outcome);
}

export type Outcome =
  | 'clean'
  | 'unread'
  | 'danger'
  | 'error'
  | 'submit-failed'
  | 'scan-failed'
  | 'missing'
  | 'changed'
  | 'in-flight';

/**
 * What a submitted file's row says now. A scan-only result writes Danger or Error over the Success
 * the file was selected with, or replaces rawScanResult on a Success; a Success whose scan read
 * nothing (some zips keep it) is unread, not clean. A failed workflow bumps scanRequestedAt. A
 * Pending result writes nothing, so it reads as in flight until `timeoutMs` passes and then as
 * missing.
 */
export function outcomeOf(
  entry: LedgerEntry,
  now: FileState | undefined,
  nowMs: number,
  timeoutMs: number
): Outcome {
  if (!now) return 'changed';
  const virusDanger = now.virus === 'Danger' && entry.before.virus !== 'Danger';
  if (now.pickle === 'Danger' || virusDanger) return 'danger';
  if (now.pickle === 'Error') return 'error';
  if (now.pickle !== 'Success') return 'changed';
  if (now.raw !== entry.before.raw) return now.unread ? 'unread' : 'clean';
  // Checked after the verdicts: a submit can throw after its workflow was made, and its result counts.
  if (entry.submitError) return 'submit-failed';
  // A submit that threw after its workflow was made has no acceptedAt; time it from the before line.
  const sentAt = Date.parse(entry.acceptedAt ?? entry.at);
  if (entry.acceptedAt && now.scanRequestedAt && Date.parse(now.scanRequestedAt) > sentAt)
    return 'scan-failed';
  return nowMs - sentAt > timeoutMs ? 'missing' : 'in-flight';
}

export type Limits = { maxDanger: number; maxError: number; maxFailures: number };

/** The counts printed at every check. Failures are failed submits and scans, missing results, and
 *  rows changed or deleted by something else since the submit. */
export function tally(outcomes: Outcome[]) {
  const by = (o: Outcome) => outcomes.filter((x) => x === o).length;
  return {
    danger: by('danger'),
    error: by('error'),
    failures: by('submit-failed') + by('scan-failed') + by('missing') + by('changed'),
    clean: by('clean'),
    unread: by('unread'),
    inFlight: by('in-flight'),
    missing: by('missing'),
    submitFailed: by('submit-failed'),
    scanFailed: by('scan-failed'),
    changed: by('changed'),
  };
}

/** Why the run stops: each count stops it once it goes over its limit, so a limit of N allows N. */
export function pickleStopReasons(counts: ReturnType<typeof tally>, limits: Limits) {
  const reasons: string[] = [];
  if (counts.danger > limits.maxDanger)
    reasons.push(`${counts.danger} Danger, over --max-danger=${limits.maxDanger}`);
  if (counts.error > limits.maxError)
    reasons.push(`${counts.error} Error, over --max-error=${limits.maxError}`);
  if (counts.failures > limits.maxFailures)
    reasons.push(`${counts.failures} failures, over --max-failures=${limits.maxFailures}`);
  return reasons;
}

/**
 * Which selected files this run submits: in --files order, only pickle names (and .zip with
 * `includeZip`), never a held file or a held version's, never a file the ledger names, then the
 * first `limit`.
 */
export function planRun<R extends { id: number; name: string; modelVersionId: number }>({
  selected,
  listed,
  hold,
  ledger,
  limit,
  includeZip = false,
}: {
  selected: R[];
  listed?: number[];
  hold?: Hold;
  ledger: Map<number, unknown>;
  limit: number;
  includeZip?: boolean;
}) {
  const takes = (name: string) => isPickleName(name) || (includeZip && ZIP_NAME.test(name));
  const rows = [...selected];
  if (listed) {
    const order = new Map(listed.map((id, i) => [id, i]));
    rows.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  }
  const isHeld = (r: R) =>
    !!hold && (hold.fileIds.includes(r.id) || hold.versionIds.includes(r.modelVersionId));
  const refusedByName = rows.filter((r) => !takes(r.name)).map((r) => r.id);
  const held = rows.filter((r) => takes(r.name) && isHeld(r)).map((r) => r.id);
  const eligible = rows.filter((r) => takes(r.name) && !isHeld(r));
  const selectedIds = new Set(rows.map((r) => r.id));
  return {
    refusedByName,
    held,
    notSelected: listed?.filter((id) => !selectedIds.has(id)),
    alreadyInLedger: eligible.filter((r) => ledger.has(r.id)).length,
    pending: eligible.filter((r) => !ledger.has(r.id)).slice(0, limit),
  };
}

/** Why a run must not start: what --execute needs, and hold ids with no row (most likely a typo). */
export function runRefusals({
  execute,
  files,
  hold,
  ledger,
  ledgerExists,
  newLedger,
  unmatched,
}: {
  execute: boolean;
  files?: string;
  hold?: string;
  ledger?: string;
  /** Whether the --ledger file exists, and whether --new-ledger says to start one. */
  ledgerExists?: boolean;
  newLedger?: boolean;
  unmatched?: Hold;
}) {
  const refusals: string[] = [];
  if (execute && !files) refusals.push('--files is required with --execute');
  if (execute && !hold) refusals.push('--hold is required with --execute');
  if (execute && !ledger) refusals.push('--ledger is required with --execute');
  // A mistyped path must not read as an empty ledger, which would resubmit everything.
  if (execute && ledger && !ledgerExists && !newLedger)
    refusals.push('--ledger names no file; pass --new-ledger to start one');
  if (ledger && ledgerExists && newLedger)
    refusals.push('--new-ledger, but the --ledger file already exists');
  if (unmatched && (unmatched.versionIds.length || unmatched.fileIds.length))
    refusals.push(`hold ids with no row: ${JSON.stringify(unmatched)}`);
  return refusals;
}

const PRIORITIES = ['low', 'normal', 'high'] as const;
export function parsePriority(value = 'low') {
  if (!PRIORITIES.includes(value as (typeof PRIORITIES)[number]))
    throw new Error('--priority must be low, normal or high');
  return value as (typeof PRIORITIES)[number];
}

/** Writes the ledger's before line, then submits, then records how the submit ended. */
export async function submitRecorded(
  fileId: number,
  before: FileState,
  record: (line: LedgerLine) => void,
  submit: () => Promise<unknown>,
  describeError: (e: unknown) => string
) {
  record({ fileId, at: new Date().toISOString(), before });
  try {
    await submit();
    record({ fileId, acceptedAt: new Date().toISOString() });
    return true;
  } catch (e) {
    record({ fileId, submitError: describeError(e) });
    return false;
  }
}

type Check = { counts: ReturnType<typeof tally>; stop: string[] };

/**
 * Submits `pending` in batches. Before each batch it checks the limits, and waits while the batch
 * would put more than `maxInFlight` files in flight, since a result arrives long after its submit
 * and the limits can only count results. After the last batch it waits until nothing is in flight
 * (a file with no result turns missing after the timeout), so the final counts are complete.
 */
export async function runBatches<R>({
  pending,
  batchSize,
  maxInFlight,
  check,
  submitBatch,
  wait,
}: {
  pending: R[];
  batchSize: number;
  maxInFlight: number;
  check: () => Promise<Check>;
  submitBatch: (batch: R[]) => Promise<void>;
  wait: () => Promise<void>;
}) {
  let last = await check();
  for (let i = 0; i < pending.length && !last.stop.length; ) {
    const batch = pending.slice(i, i + Math.max(1, Math.min(batchSize, maxInFlight)));
    if (last.counts.inFlight + batch.length > maxInFlight) {
      await wait();
      last = await check();
      continue;
    }
    await submitBatch(batch);
    i += batch.length;
    last = await check();
  }
  while (last.counts.inFlight > 0) {
    await wait();
    last = await check();
  }
  return last;
}

/** A start schedule shared by every worker, so starts are spaced 60s/rate apart whatever the concurrency. */
export function startSlots(perMinute: number) {
  let nextStart = 0;
  return () => {
    const now = Date.now();
    const wait = Math.max(0, nextStart - now);
    nextStart = Math.max(now, nextStart) + 60_000 / perMinute;
    return new Promise<void>((resolve) => setTimeout(resolve, wait));
  };
}

/**
 * Runs one batch, each task taking its start slot first. Not limitConcurrency's betweenTasksFn: that
 * takes a slot before it knows whether a task is left, so each batch would spend empty slots.
 */
export function submitPaced<R>(
  batch: R[],
  concurrency: number,
  slot: () => Promise<void>,
  submit: (row: R) => Promise<void>
) {
  return limitConcurrency(
    batch.map((row) => async () => {
      await slot();
      await submit(row);
    }),
    { limit: concurrency }
  );
}
