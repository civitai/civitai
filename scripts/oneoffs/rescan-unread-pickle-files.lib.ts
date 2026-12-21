import type { Hold } from './maintenance-rescan.lib';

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
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const entry = JSON.parse(line) as LedgerLine;
    if ('before' in entry) entries.set(entry.fileId, { at: entry.at, before: entry.before });
    else {
      const known = entries.get(entry.fileId);
      if (!known)
        throw new Error(`ledger: an outcome for file ${entry.fileId} with no before line`);
      Object.assign(known, entry);
    }
  }
  return entries;
}

export type Outcome =
  | 'clean'
  | 'danger'
  | 'error'
  | 'submit-failed'
  | 'scan-failed'
  | 'missing'
  | 'changed'
  | 'in-flight';

/**
 * What a submitted file's row says now. A scan-only result writes Danger or Error over the Success
 * the file was selected with, or replaces rawScanResult on a clean one; a failed workflow bumps
 * scanRequestedAt. A Pending result writes nothing, so it reads as in flight until `timeoutMs`
 * passes and then as missing.
 */
export function outcomeOf(
  entry: LedgerEntry,
  now: FileState | undefined,
  nowMs: number,
  timeoutMs: number
): Outcome {
  if (entry.submitError) return 'submit-failed';
  if (!now) return 'changed';
  const virusDanger = now.virus === 'Danger' && entry.before.virus !== 'Danger';
  if (now.pickle === 'Danger' || virusDanger) return 'danger';
  if (now.pickle === 'Error') return 'error';
  if (now.pickle !== 'Success') return 'changed';
  if (now.raw !== entry.before.raw) return 'clean';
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
 * Which selected files this run submits: in --files order, only pickle names, never a held file or
 * a held version's, never a file the ledger names, then the first `limit`.
 */
export function planRun<R extends { id: number; name: string; modelVersionId: number }>({
  selected,
  listed,
  hold,
  ledger,
  limit,
}: {
  selected: R[];
  listed?: number[];
  hold?: Hold;
  ledger: Map<number, unknown>;
  limit: number;
}) {
  const rows = [...selected];
  if (listed) {
    const order = new Map(listed.map((id, i) => [id, i]));
    rows.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
  }
  const isHeld = (r: R) =>
    !!hold && (hold.fileIds.includes(r.id) || hold.versionIds.includes(r.modelVersionId));
  const refusedByName = rows.filter((r) => !isPickleName(r.name)).map((r) => r.id);
  const held = rows.filter((r) => isPickleName(r.name) && isHeld(r)).map((r) => r.id);
  const eligible = rows.filter((r) => isPickleName(r.name) && !isHeld(r));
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
  unmatched,
}: {
  execute: boolean;
  files?: string;
  hold?: string;
  ledger?: string;
  unmatched?: Hold;
}) {
  const refusals: string[] = [];
  if (execute && !files) refusals.push('--files is required with --execute');
  if (execute && !hold) refusals.push('--hold is required with --execute');
  if (execute && !ledger) refusals.push('--ledger is required with --execute');
  if (unmatched && (unmatched.versionIds.length || unmatched.fileIds.length))
    refusals.push(`hold ids with no row: ${JSON.stringify(unmatched)}`);
  return refusals;
}
