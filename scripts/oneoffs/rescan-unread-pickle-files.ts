/**
 * Re-submits to the orchestrator scan every loadable model file whose stored pickle verdict is
 * Success although the scan read nothing: the legacy scanner's summary says it read no files, or the
 * orchestrator's step skipped an unrecognised format or could not parse it. The scans are marked
 * scan-only, so each result goes through applyScanOnlyOutcome: it writes the pickle verdict with its
 * rawScanResult, a virus Danger, and scannedAt unless the virus verdict stays Pending. It refreshes
 * the version's caches and search entry when a verdict changes, unpublishes nothing and runs no
 * hash checks.
 * A written result replaces `rawScanResult`, so the file leaves the selection; one that came back
 * Pending, failed, or is still in flight stays in it, but no run submits a file its ledger names.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/rescan-unread-pickle-files.ts            # dry run
 *   pnpm run tsscript scripts/oneoffs/rescan-unread-pickle-files.ts --files=list.json --hold=hold.json \
 *     --ledger=ledger.jsonl --execute --target=production [--limit=500]
 *
 * Options:
 *   --execute       Submit scans. Without it nothing is written or sent; with --ledger, the dry run
 *                   prints the counts of the files that ledger names.
 *   --target=T      Required with --execute: production or non-production, and it must match the
 *                   DATABASE_ENVIRONMENT this run is configured for.
 *   --files=PATH    Required with --execute. A JSON array of file ids, submitted in that order. A file
 *                   is still submitted only if the selection takes it and its name ends in .pt, .ckpt,
 *                   .bin or .pth; the others are counted and listed.
 *   --hold=PATH     Required with --execute. JSON {versionIds, fileIds}: files never submitted. An id
 *                   with no row refuses the run.
 *   --ledger=PATH   Required with --execute. JSONL; a line goes in before each submit, and no file it
 *                   names is submitted again, whatever came of it. Keep one ledger for every run of
 *                   one id list (its limits count every file in it); lists in separate ledgers must
 *                   not share ids. Run one process per ledger at a time.
 *   --limit=N       Submit at most N files this run, the first in --files order (default: all).
 *   --priority=P    low (default), normal or high.
 *   --max-danger=N, --max-error=N, --max-failures=N
 *                   Stop submitting once that count, over every file in the ledger, goes over N: a
 *                   limit of N allows N (defaults 3, 3, 3). Failures are failed submits and scans,
 *                   files with no result after --result-timeout, and rows changed by something else.
 *                   The counts are printed at every check, with the files still in flight.
 *   --result-timeout=MIN  Minutes before a file with no result counts as missing (default 60).
 *   --max-in-flight=N  Submit only while at most N files are waiting for a result (default 10). After
 *                   the last submit the run waits until none are, so its final counts are complete.
 *   --new-ledger    Start the --ledger file. Without it a --ledger path that names no file refuses
 *                   the run.
 *   --concurrency=N Parallel submissions (default 5).
 *   --rate=N        Submit at most N files a minute (default 2).
 *   --file-ids=a,b     Only these files (still subject to the selection). Dry run only.
 *   --version-ids=a,b  Only these versions' files of the rescanned types (still subject to the
 *                      selection). Not with --file-ids. The dry run lists versions with no such file.
 *                      Dry run only.
 */
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { Prisma } from '@prisma/client';
import { dbRead } from '~/server/db/client';
import {
  createModelFileScanRequest,
  ModelFileScanSubmissionError,
} from '~/server/services/orchestrator/orchestrator.service';
import { SCAN_ONLY_RESCAN_OP } from '~/server/services/orchestrator/model-scan-ops';
import { PICKLE_LOADED_FILE_TYPES } from '~/server/services/model-file-scan.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { parseHold } from './maintenance-rescan.lib';
import { unmatchedHoldIds } from './maintenance-rescan.queries';
import {
  addLedgerLine,
  expandVersions,
  idFilter,
  outcomeOf,
  parseFileList,
  parsePriority,
  pickleStopReasons,
  planRun,
  readLedgerText,
  runBatches,
  runRefusals,
  submitRecorded,
  tally,
  type FileState,
  type LedgerEntry,
} from './rescan-unread-pickle-files.lib';
import { scanSubmitRefusals } from './scan-submit-refusals';
import type { ModelType } from '~/shared/utils/prisma/enums';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
function positive(name: string, fallback: number) {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}
function atLeastZero(name: string, fallback: number) {
  const value = Number(flag(name) ?? fallback);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a whole number`);
  return value;
}
const limit = flag('limit') ? positive('limit', 0) : Infinity;
const concurrency = positive('concurrency', 5);
const perMinute = positive('rate', 2);
const limits = {
  maxDanger: atLeastZero('max-danger', 3),
  maxError: atLeastZero('max-error', 3),
  maxFailures: atLeastZero('max-failures', 3),
};
const timeoutMs = positive('result-timeout', 60) * 60_000;
const priority = parsePriority(flag('priority'));
const maxInFlight = positive('max-in-flight', 10);
if (!Number.isInteger(maxInFlight)) throw new Error('--max-in-flight must be a whole number');

// One schedule shared by every worker, so starts are spaced 60s/rate apart whatever the concurrency.
let nextStart = 0;
function awaitStartSlot(): Promise<void> {
  const now = Date.now();
  const wait = Math.max(0, nextStart - now);
  nextStart = Math.max(now, nextStart) + 60_000 / perMinute;
  return new Promise<void>((resolve) => setTimeout(resolve, wait));
}
const filesPath = flag('files');
const ids = idFilter(flag('file-ids'), flag('version-ids'));
if (filesPath && (ids.fileIds || ids.versionIds))
  throw new Error('Pass --files, or --file-ids / --version-ids, not both');
const listed = filesPath ? parseFileList(readFileSync(filesPath, 'utf8')) : undefined;
let fileIds = listed ?? ids.fileIds;

// A submission inside this window is still in flight; submitting again would only double the work.
const IN_FLIGHT_MS = 24 * 60 * 60 * 1000;
const PAGE = 1000;
// Safetensors and GGUF honestly read no pickle; 'null' is a file with no recorded format.
const PICKLE_CAPABLE_FORMATS = ['PickleTensor', 'pt', 'Diffusers', 'Other', 'null'];
/** Submits between two checks of the stop limits. */
const CHECK_EVERY = 5;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Row = {
  id: number;
  name: string;
  type: string;
  url: string;
  sizeKB: number;
  modelVersionId: number;
  baseModel: string;
  modelId: number;
  modelType: ModelType;
};

function selectPage(afterId: number) {
  const inFlightSince = new Date(Date.now() - IN_FLIGHT_MS);
  return dbRead.$queryRaw<Row[]>`
    SELECT mf.id, mf.name, mf.type, mf.url, mf."sizeKB", mv.id AS "modelVersionId", mv."baseModel",
      m.id AS "modelId", m.type AS "modelType"
    FROM "ModelFile" mf
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mf.id > ${afterId}
      AND mf.type IN (${Prisma.join(PICKLE_LOADED_FILE_TYPES)})
      AND mf."pickleScanResult" = 'Success'
      AND (
        (mf."rawScanResult"->>'picklescanOutput' LIKE '%Scanned files: 0%'
          AND coalesce(mf.metadata->>'format', 'null') IN (${Prisma.join(PICKLE_CAPABLE_FORMATS)}))
        OR (mf."rawScanResult"->'steps'->1->>'$type' = 'modelPickleScan'
          AND (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'parseError'
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' LIKE 'skipped%'
              AND mf."rawScanResult"->'steps'->1->'output'->>'status' NOT IN ('skippedSafetensors', 'skippedGguf'))
            OR (mf."rawScanResult"->'steps'->1->'output'->>'status' = 'clean'
              AND lower(mf.name) NOT LIKE '%.zip'
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'scannedFileCount', '0') = '0'
              AND coalesce(mf."rawScanResult"->'steps'->1->'output'->>'output', '') NOT SIMILAR TO '%Scanned files: [1-9]%')))
      )
      AND mf.exists IS NOT FALSE
      AND (mf."scanRequestedAt" IS NULL OR mf."scanRequestedAt" < ${inFlightSince})
      ${fileIds?.length ? Prisma.sql`AND mf.id IN (${Prisma.join(fileIds)})` : Prisma.empty}
    ORDER BY mf.id
    LIMIT ${PAGE}`;
}

async function readStates(fileIds: number[]) {
  const states = new Map<number, FileState>();
  for (let i = 0; i < fileIds.length; i += PAGE) {
    const rows = await dbRead.$queryRaw<
      { id: number; pickle: string; virus: string; raw: string | null; requested: Date | null }[]
    >`
      SELECT id, "pickleScanResult" AS pickle, "virusScanResult" AS virus,
        md5("rawScanResult"::text) AS raw, "scanRequestedAt" AS requested
      FROM "ModelFile" WHERE id = ANY(${fileIds.slice(i, i + PAGE)}::int[])`;
    for (const r of rows)
      states.set(r.id, {
        pickle: r.pickle,
        virus: r.virus,
        raw: r.raw,
        scanRequestedAt: r.requested?.toISOString() ?? null,
      });
  }
  return states;
}

async function main() {
  const holdPath = flag('hold');
  const ledgerPath = flag('ledger');
  const hold = holdPath ? parseHold(readFileSync(holdPath, 'utf8')) : undefined;
  const refusals = [
    ...(execute ? scanSubmitRefusals(flag('target')) : []),
    ...runRefusals({
      execute,
      files: filesPath,
      hold: holdPath,
      ledger: ledgerPath,
      ledgerExists: !!ledgerPath && existsSync(ledgerPath),
      newLedger: args.includes('--new-ledger'),
      unmatched: hold && (await unmatchedHoldIds(dbRead, hold)),
    }),
  ];
  if (refusals.length) throw new Error(`Refusing to run:\n- ${refusals.join('\n- ')}`);
  const ledger: Map<number, LedgerEntry> =
    ledgerPath && existsSync(ledgerPath)
      ? readLedgerText(readFileSync(ledgerPath, 'utf8'))
      : new Map();

  let versionReport: Record<string, unknown> | undefined;
  if (ids.versionIds) {
    const files = await dbRead.modelFile.findMany({
      where: {
        modelVersionId: { in: ids.versionIds },
        type: { in: PICKLE_LOADED_FILE_TYPES },
      },
      select: { id: true, modelVersionId: true },
    });
    const expanded = expandVersions(ids.versionIds, files);
    fileIds = expanded.fileIds;
    versionReport = {
      versions: ids.versionIds.length,
      files: expanded.fileIds.length,
      versionsWithoutFiles: expanded.versionsWithoutFiles,
    };
    if (!fileIds.length) fileIds = [-1];
  }

  const selectedRows: Row[] = [];
  for (let afterId = 0; ; ) {
    const page = await selectPage(afterId);
    if (!page.length) break;
    afterId = page[page.length - 1].id;
    selectedRows.push(...page);
  }
  const { refusedByName, held, notSelected, alreadyInLedger, pending } = planRun({
    selected: selectedRows,
    listed,
    hold,
    ledger,
    limit,
  });

  const byType = new Map<string, { files: number; kb: number }>();
  for (const row of pending) {
    const t = byType.get(row.type) ?? { files: 0, kb: 0 };
    byType.set(row.type, { files: t.files + 1, kb: t.kb + row.sizeKB });
  }

  const check = async () => {
    const states = await readStates([...ledger.keys()]);
    const nowMs = Date.now();
    const outcomes = [...ledger].map(([id, entry]) =>
      outcomeOf(entry, states.get(id), nowMs, timeoutMs)
    );
    const counts = tally(outcomes);
    const stop = pickleStopReasons(counts, limits);
    console.log(
      JSON.stringify({ at: new Date(nowMs).toISOString(), inLedger: ledger.size, ...counts })
    );
    return { counts, stop };
  };

  let submitted = 0;
  const skippedAtSubmit: number[] = [];
  const describeError = (e: unknown) =>
    e instanceof ModelFileScanSubmissionError ? e.code : (e as Error).message ?? String(e);
  const last = execute
    ? await runBatches({
        pending,
        batchSize: CHECK_EVERY,
        maxInFlight,
        check,
        wait: () => sleep(60_000),
        submitBatch: (batch) =>
          limitConcurrency(
            batch.map((row) => async () => {
              const before = (await readStates([row.id])).get(row.id);
              // Another run or job may have sent it since the selection read it.
              const requested = before && Date.parse(before.scanRequestedAt ?? '');
              if (!before || (requested && requested > Date.now() - IN_FLIGHT_MS))
                return void skippedAtSubmit.push(row.id);
              const sent = await submitRecorded(
                row.id,
                before,
                (line) => {
                  appendFileSync(ledgerPath as string, JSON.stringify(line) + '\n');
                  addLedgerLine(ledger, line);
                },
                () =>
                  createModelFileScanRequest({
                    fileId: row.id,
                    modelVersionId: row.modelVersionId,
                    modelId: row.modelId,
                    modelType: row.modelType,
                    baseModel: row.baseModel,
                    url: row.url,
                    priority,
                    op: SCAN_ONLY_RESCAN_OP,
                  }),
                describeError
              );
              if (sent) submitted++;
            }),
            { limit: concurrency, betweenTasksFn: awaitStartSlot }
          ),
      })
    : ledger.size
    ? await check()
    : undefined;

  const totalKB = [...byType.values()].reduce((sum, t) => sum + t.kb, 0);
  console.log(
    JSON.stringify(
      {
        mode: execute ? 'execute' : 'dry-run',
        priority,
        ...(versionReport && { versionIds: versionReport }),
        ...(listed && { listed: listed.length, notSelected }),
        selected: selectedRows.length,
        refusedByName,
        held,
        alreadyInLedger,
        toSubmit: pending.length,
        totalBytes: Math.round(totalKB * 1024),
        byType: Object.fromEntries(byType),
        ...(execute && { submitted, skippedAtSubmit }),
        ...(last && { results: last.counts, stopped: last.stop.length ? last.stop : null }),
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
