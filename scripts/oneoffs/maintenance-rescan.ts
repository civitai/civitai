/**
 * A maintenance rescan that replaces verdicts and hashes together. Each listed LoRA-family model file
 * is re-submitted to the orchestrator scan marked MAINTENANCE_RESCAN_OP with the SHA256 its served
 * bytes are expected to hash to (from maintenance-rescan-hash.ts). The result goes through
 * applyScanOutcome as any scan does, except that it is dropped whole when the file's url changed
 * since the submit or the scanned SHA256 is not the expected one, sends no hash-fix notice, runs no
 * duplicate-hash check, and never
 * unpublishes: a Danger is written and logged for a moderator.
 *
 * The script's only database write is the scanRequestedAt stamp every scan submit makes: it never
 * resets a verdict to Pending and never marks a file missing. Before each submit it appends the file's current row and hashes to the --snapshot
 * file, then a submittedAt line once the submit succeeds; a later run skips a file with one. A file's
 * first snapshot line is its state before the run.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/maintenance-rescan.ts --input=hashes.jsonl --hold=hold.json            # dry run
 *   pnpm run tsscript scripts/oneoffs/maintenance-rescan.ts --input=hashes.jsonl --hold=hold.json \
 *     --snapshot=snapshot.jsonl --execute --target=production [--limit=50]
 *
 * Options:
 *   --input=PATH       Required. JSONL of {fileId, sha256}, as maintenance-rescan-hash.ts writes it.
 *   --hold=PATH        Required. JSON {versionIds, fileIds} never selected, read or submitted. Keep it
 *                      out of the repository. An id matching no row is a warning on a dry run
 *                      and refuses --execute.
 *   --any-type=PATH    JSON array of file ids accepted whatever their file or model type. Every other
 *                      check still applies to them. Without it only Model files of LoRA-family models are taken.
 *   --snapshot=PATH    Required with --execute. JSONL each file's row and hashes are appended to before
 *                      its submit.
 *   --execute          Submit scans. Without it nothing is written or sent.
 *   --target=T         Required with --execute: production or non-production, matching the database.
 *   --limit=N          Submit at most N files this run (default: all).
 *   --unpublished=PATH JSON array of file ids that may be on an unpublished version or model.
 *   --result-wait=N    Minutes to wait for a scan in flight before the run stops (default 30).
 *   --rate=N           Submit at most N files a minute (default 2).
 *   --max-failures=N   Stop once mismatches, url changes and failed scans or submits pass N (default 10).
 *   --max-flagged=N    Stop once Danger, Error and Pending verdicts written, plus minor and POI
 *                      flags, pass N (default 3).
 *
 * Before each submit the scans still in flight are counted as if all came back bad, and the submit
 * waits until that total is within both limits. A submit that failed may still have started a scan,
 * so it stays in flight until a result is recorded.
 *
 * The run also stops when any version or model in it is no longer published. That check also runs
 * before the first submit, so an unpublished file not in --unpublished stops the whole run.
 */
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { dbRead } from '~/server/db/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  createModelFileScanRequest,
  ModelFileScanSubmissionError,
} from '~/server/services/orchestrator/orchestrator.service';
import { MAINTENANCE_RESCAN_OP } from '~/server/services/orchestrator/model-scan-ops';
import {
  countResults,
  ineligibleReason,
  mayStart,
  parseAnyType,
  parseExpected,
  parseHold,
  parseUnpublished,
  stopReason,
  unpublishedIn,
  withoutHeldFiles,
} from './maintenance-rescan.lib';
import {
  countHeldVersionFiles,
  type RunFileRow,
  selectRunFiles,
  unmatchedHoldIds,
} from './maintenance-rescan.queries';
import { scanSubmitRefusals } from './scan-submit-refusals';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
function positive(name: string, fallback: number) {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}
const limit = flag('limit') ? positive('limit', 0) : Infinity;
const perMinute = positive('rate', 2);
const resultWaitMs = positive('result-wait', 30) * 60_000;
function wholeNumber(name: string, fallback: number) {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a whole number`);
  return value;
}
const maxFailures = wholeNumber('max-failures', 10);
const maxFlagged = wholeNumber('max-flagged', 3);

let nextStart = 0;
function awaitStartSlot(): Promise<void> {
  const now = Date.now();
  const wait = Math.max(0, nextStart - now);
  nextStart = Math.max(now, nextStart) + 60_000 / perMinute;
  return new Promise<void>((resolve) => setTimeout(resolve, wait));
}

const CHUNK = 1000;
const POLL_MS = 15_000;
const chunks = <T>(items: T[]) =>
  Array.from({ length: Math.ceil(items.length / CHUNK) }, (_, i) =>
    items.slice(i * CHUNK, (i + 1) * CHUNK)
  );

/** The files of the run, never a held version's. */
async function loadFiles(fileIds: number[], heldVersionIds: number[]) {
  const rows: RunFileRow[] = [];
  for (const ids of chunks(fileIds))
    rows.push(...(await selectRunFiles(dbRead, ids, heldVersionIds)));
  return rows;
}

async function countHeldByVersion(fileIds: number[], heldVersionIds: number[]) {
  let held = 0;
  for (const ids of chunks(fileIds))
    held += await countHeldVersionFiles(dbRead, ids, heldVersionIds);
  return held;
}

async function snapshot(fileId: number) {
  const row = await dbRead.modelFile.findUnique({
    where: { id: fileId },
    select: {
      id: true,
      url: true,
      virusScanResult: true,
      virusScanMessage: true,
      pickleScanResult: true,
      pickleScanMessage: true,
      scannedAt: true,
      scanRequestedAt: true,
      headerData: true,
      rawScanResult: true,
      hashes: { select: { type: true, hash: true } },
    },
  });
  return { fileId, at: new Date().toISOString(), row };
}

/** The files a past run submitted: those with a submittedAt line. A snapshot line alone is a submit
 *  that failed, which a later run tries again. */
function readLedger(path: string) {
  if (!existsSync(path)) return new Set<number>();
  const ids = readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { fileId: number; submittedAt?: string })
    .filter((line) => line.submittedAt)
    .map((line) => line.fileId);
  return new Set(ids);
}

async function readResults(fileIds: number[]) {
  const prefix = REDIS_KEYS.WEBHOOKS.MODEL_FILE_MAINTENANCE_RESCAN_RESULT;
  const results: (string | null)[] = [];
  for (const ids of chunks(fileIds))
    results.push(...(await Promise.all(ids.map((id) => redis.get(`${prefix}:${id}`)))));
  return results;
}

async function main() {
  const inputPath = flag('input');
  const holdPath = flag('hold');
  if (!inputPath || !holdPath) throw new Error('--input and --hold are required');
  const snapshotPath = flag('snapshot');
  if (execute) {
    const refusals = scanSubmitRefusals(flag('target'));
    if (!snapshotPath) refusals.push('--snapshot is required with --execute');
    if (refusals.length) throw new Error(`Refusing to submit:\n- ${refusals.join('\n- ')}`);
  }

  const anyTypePath = flag('any-type');
  const anyType = anyTypePath ? parseAnyType(readFileSync(anyTypePath, 'utf8')) : undefined;
  const unpublishedPath = flag('unpublished');
  const unpublishedOk = unpublishedPath
    ? parseUnpublished(readFileSync(unpublishedPath, 'utf8'))
    : undefined;
  const hold = parseHold(readFileSync(holdPath, 'utf8'));
  const unmatched = await unmatchedHoldIds(dbRead, hold);
  if (unmatched.versionIds.length || unmatched.fileIds.length) {
    const message = `hold ids matching no row: ${JSON.stringify(unmatched)}`;
    if (execute) throw new Error(`Refusing to submit: ${message}`);
    console.warn(message);
  }
  const { expected: all, unread } = parseExpected(readFileSync(inputPath, 'utf8'));
  const { kept: expected, held: heldFiles } = withoutHeldFiles(all, hold);
  const expectedBy = new Map(expected.map((e) => [e.fileId, e.sha256]));
  const fileIds = expected.map((e) => e.fileId);

  const heldByVersion = await countHeldByVersion(fileIds, hold.versionIds);
  const rows = await loadFiles(fileIds, hold.versionIds);
  const ineligible: Record<string, number> = {};
  const eligible = rows.filter((row) => {
    const reason = ineligibleReason(row, anyType);
    if (reason) ineligible[reason] = (ineligible[reason] ?? 0) + 1;
    return !reason;
  });
  const notFound = fileIds.length - heldByVersion - rows.length;

  const ledger = snapshotPath ? readLedger(snapshotPath) : new Set<number>();
  // A recorded result also counts as submitted: a submit can throw after its workflow was created.
  const recorded = await readResults(eligible.map((row) => row.id));
  eligible.forEach((row, i) => recorded[i] && ledger.add(row.id));
  const pending = eligible.filter((row) => !ledger.has(row.id)).slice(0, limit);

  const submitted: number[] = [];
  const submitFailures: { id: number; reason: string }[] = [];
  let stopped: string | undefined;

  const sent = () => [...ledger, ...submitted, ...submitFailures.map((f) => f.id)];
  const check = async () => {
    const run = await loadFiles(
      eligible.map((row) => row.id),
      hold.versionIds
    );
    const counts = countResults(await readResults(sent()));
    const rule = { counts, submitFailures: submitFailures.length, maxFailures, maxFlagged };
    return {
      stop: stopReason({ ...rule, unpublished: unpublishedIn(run, unpublishedOk) }),
      ready: mayStart(rule),
      inFlight: counts['in-flight'] ?? 0,
    };
  };
  /** Waits until `done`, and returns why the run must stop instead, if it must. */
  const waitFor = async (done: (state: Awaited<ReturnType<typeof check>>) => boolean) => {
    const deadline = Date.now() + resultWaitMs;
    for (;;) {
      const state = await check();
      if (state.stop || done(state)) return state.stop;
      if (Date.now() >= deadline)
        return `${state.inFlight} scans still have no result after ${
          resultWaitMs / 60_000
        } minutes`;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  };

  stopped = (await check()).stop;
  if (execute && !stopped) {
    for (const row of pending) {
      stopped = await waitFor((state) => state.ready);
      if (stopped) break;
      await awaitStartSlot();
      appendFileSync(snapshotPath as string, JSON.stringify(await snapshot(row.id)) + '\n');
      try {
        await createModelFileScanRequest({
          fileId: row.id,
          modelVersionId: row.modelVersionId,
          modelId: row.modelId,
          modelType: row.modelType,
          baseModel: row.baseModel,
          url: row.url,
          priority: 'low',
          op: MAINTENANCE_RESCAN_OP,
          expectedSha256: expectedBy.get(row.id),
        });
        submitted.push(row.id);
        appendFileSync(
          snapshotPath as string,
          JSON.stringify({ fileId: row.id, submittedAt: new Date().toISOString() }) + '\n'
        );
      } catch (e) {
        const reason =
          e instanceof ModelFileScanSubmissionError ? e.code : (e as Error).message ?? String(e);
        submitFailures.push({ id: row.id, reason });
      }
      console.log(`submitted ${submitted.length}, ${submitFailures.length} failed to submit`);
    }
    // The last scans are checked too, so the printed results are final unless the wait ran out.
    stopped ??= await waitFor((state) => state.inFlight === 0);
  }

  const results = countResults(await readResults(sent()));
  console.log(
    JSON.stringify(
      {
        mode: execute ? 'execute' : 'dry-run',
        input: all.length,
        unreadByHashStep: unread,
        held: heldFiles + heldByVersion,
        notFound,
        ineligible,
        ...(anyType && { anyTypeListed: anyType.size }),
        eligible: eligible.length,
        alreadySubmitted: eligible.length - eligible.filter((r) => !ledger.has(r.id)).length,
        ...(execute && { submitted: submitted.length, submitFailures }),
        // 'not-reverified': the virus scanner could not read the file, so its stored verdict stands.
        results,
        stopped: stopped ?? null,
      },
      null,
      2
    )
  );
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
