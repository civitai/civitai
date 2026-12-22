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
 * resets a verdict to Pending and never marks a file missing. Before each submit it appends the
 * file's current row and hashes to the --snapshot file. From then on the file counts as sent, in this
 * run and in a later one on the same snapshot file, unless a notStarted line follows. A file's first
 * snapshot line is its state before the run. Restart a batch on its own snapshot file, and start
 * another batch on a new one.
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
 *   --new-snapshot     Required with --execute when the snapshot file does not exist yet, and refused
 *                      when it does. A lost snapshot file would otherwise start the limits over.
 *   --execute          Submit scans. Without it nothing is written or sent.
 *   --target=T         Required with --execute: production or non-production, matching the database.
 *   --limit=N          Submit at most N files this run (default: all).
 *   --unpublished=PATH JSON array of file ids that may be on an unpublished version or model.
 *   --resubmit=PATH    JSON array of file ids to send again although they were sent or have a result.
 *                      The old result is deleted. List a file only once its earlier scan is known to
 *                      have ended. Each is sent again once per snapshot file, and the run sends
 *                      nothing else.
 *   --result-wait=N    Minutes to wait for a scan in flight before the run stops (default 30).
 *   --rate=N           Submit at most N files a minute (default 2).
 *   --max-failures=N   Stop once mismatches, url changes and failed scans or submits pass N (default 10).
 *   --max-flagged=N    Stop once Danger, Error and Pending verdicts written, plus minor and POI
 *                      flags, pass N (default 3).
 *
 * Before each submit the scans still in flight are counted as if all came back bad, and the submit
 * waits until that total is within both limits. A submit that failed may still have started a scan,
 * so it stays in flight until a result is recorded, also across a restart. Only a file reported absent
 * or a request the orchestrator refused counts as not started; a later run tries those again.
 *
 * --execute is refused when any file of the input would be left out, other than a held one: a file
 * that was not read, has no row, is not eligible, or has a result from another run. It is also
 * refused for a file that is not a weights file and has the bytes of an official file, since saving
 * its scan would replace the upload with a link and delete it. That is checked again before its submit.
 *
 * Exits 0 when the run went to its end and every scan sent gave a result other than failed, mismatch
 * or url-changed, 2 when not, and 1 on an error. Run it as a Job with backoffLimit 0, restartPolicy
 * Never and the snapshot on a volume that outlives the pod.
 *
 * The run also stops when any version or model in it is no longer published. That check also runs
 * before the first submit, so an unpublished file not in --unpublished stops the whole run.
 */
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { dbRead } from '~/server/db/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { findOfficialFileByHash } from '~/server/services/model-file.service';
import { createModelFileScanRequest } from '~/server/services/orchestrator/orchestrator.service';
import { MAINTENANCE_RESCAN_OP } from '~/server/services/orchestrator/model-scan-ops';
import { constants, type ModelFileType } from '~/server/common/constants';
import { primaryModelFileTypes } from '~/utils/file-display-helpers';
import {
  exitCode,
  ineligibleReason,
  inputProblems,
  parseAnyType,
  parseExpected,
  parseHold,
  parseLedger,
  parseResubmit,
  parseUnpublished,
  planSends,
  ScanNotStarted,
  unpublishedIn,
  withoutHeldFiles,
} from './maintenance-rescan.lib';
import {
  countHeldVersionFiles,
  type RunFileRow,
  selectRunFiles,
  unmatchedHoldIds,
} from './maintenance-rescan.queries';
import { sendRescans } from './maintenance-rescan.run';
import { scanSubmitRefusals } from './scan-submit-refusals';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
const OPTIONS = [
  ...['input', 'hold', 'any-type', 'snapshot', 'target', 'limit', 'unpublished', 'resubmit'],
  ...['result-wait', 'rate', 'max-failures', 'max-flagged'],
];
const unknown = args.filter(
  (a) =>
    !['--execute', '--new-snapshot'].includes(a) && !OPTIONS.some((o) => a.startsWith(`--${o}=`))
);
if (unknown.length) throw new Error(`unknown options: ${unknown.join(' ')}`);
function positive(name: string, fallback: number) {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}
const limit = flag('limit') !== undefined ? positive('limit', 0) : Infinity;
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
    else if (existsSync(snapshotPath) === args.includes('--new-snapshot'))
      refusals.push(
        args.includes('--new-snapshot')
          ? 'the --snapshot file exists already: leave out --new-snapshot to go on with it'
          : 'the --snapshot file does not exist: pass --new-snapshot only for a batch never started'
      );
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
  /** Whether the site would replace the file with a link to an official file and delete it. */
  const matchesOfficial = async (row: RunFileRow) =>
    row.ownerId !== constants.system.officialUserId &&
    !primaryModelFileTypes.includes(row.type as ModelFileType) &&
    !!(await findOfficialFileByHash({ sha256: expectedBy.get(row.id) as string }));

  const heldByVersion = await countHeldByVersion(fileIds, hold.versionIds);
  const rows = await loadFiles(fileIds, hold.versionIds);
  const ineligible: Record<string, number> = {};
  const eligible = rows.filter((row) => {
    const reason = ineligibleReason(row, anyType);
    if (reason) ineligible[reason] = (ineligible[reason] ?? 0) + 1;
    return !reason;
  });
  const notFound = fileIds.length - heldByVersion - rows.length;

  const officialMatches: number[] = [];
  for (const row of eligible) if (await matchesOfficial(row)) officialMatches.push(row.id);
  const sendable = eligible.filter((row) => !officialMatches.includes(row.id));

  const resubmitPath = flag('resubmit');
  const resubmit = resubmitPath ? parseResubmit(readFileSync(resubmitPath, 'utf8')) : undefined;
  const ledger = parseLedger(
    snapshotPath && existsSync(snapshotPath) ? readFileSync(snapshotPath, 'utf8') : ''
  );
  const recorded = await readResults(sendable.map((row) => row.id));
  const { pending, earlier, again, alreadySent } = planSends(sendable, recorded, ledger, resubmit);
  const sendableIds = new Set(sendable.map((row) => row.id));
  const resubmitUnknown = [...(resubmit ?? [])].filter((id) => !sendableIds.has(id));
  const problems = inputProblems({
    unread,
    notFound,
    ineligible,
    officialMatches,
    earlier,
    resubmitUnknown,
  });
  if (problems.length) {
    const message = `the input cannot be sent as it is:\n- ${problems.join('\n- ')}`;
    if (execute) throw new Error(`Refusing to submit: ${message}`);
    console.warn(message);
  }

  const append = (line: object) =>
    appendFileSync(snapshotPath as string, JSON.stringify(line) + '\n');
  const { submitted, notStarted, uncertain, results, stopped } = await sendRescans(
    {
      pending: pending.slice(0, limit),
      alreadySent,
      execute,
      maxFailures,
      maxFlagged,
      resultWaitMs,
      pollMs: POLL_MS,
    },
    {
      unpublished: async () => {
        const run = await loadFiles(
          sendable.map((row) => row.id),
          hold.versionIds
        );
        return unpublishedIn(run, unpublishedOk);
      },
      readResults,
      prepare: async (row) => {
        await awaitStartSlot();
        const line = await snapshot(row.id);
        if (!again.has(row.id)) return append(line);
        // Deleted before the line is written, or a restart could take the old result for the new one.
        await redis.del(`${REDIS_KEYS.WEBHOOKS.MODEL_FILE_MAINTENANCE_RESCAN_RESULT}:${row.id}`);
        append({ ...line, resubmit: true });
      },
      submit: async (row) => {
        // Read again: hours may have passed since the start of the run.
        const [now] = await loadFiles([row.id], hold.versionIds);
        if (!now) throw new ScanNotStarted('its row is gone');
        if (await matchesOfficial(now)) throw new ScanNotStarted('it matches an official file');
        return createModelFileScanRequest({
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
      },
      recordNotStarted: (fileId, reason) => append({ fileId, notStarted: reason }),
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      now: Date.now,
      log: console.log,
    }
  );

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
        officialMatches,
        alreadySent: alreadySent.length,
        earlierResults: earlier,
        toSend: Math.min(pending.length, limit),
        ...(execute && { submitted: submitted.length, notStarted, uncertain }),
        // 'not-reverified': the virus scanner could not read the file, so its stored verdict stands.
        results,
        stopped: stopped ?? null,
      },
      null,
      2
    )
  );
  return exitCode({ stopped, notStarted, results });
}

main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
