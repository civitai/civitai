/**
 * Puts files a maintenance rescan wrote back to their state before it, from the --snapshot file
 * maintenance-rescan.ts appends to (or an export in the same shape). Only the --file ids given, and
 * for each only its first snapshot line.
 *
 * The dry run (the default) prints, per file, its current and saved scan fields and a fingerprint
 * of both. --execute needs those fingerprints back as --expect, and in one transaction per file
 * refuses a file whose row or saved line changed since, so a newer scan or a moderator's change is
 * never overwritten and only the reviewed values are written. It refuses a file with no recorded
 * rescan result, since a rescan still in flight would overwrite the restore (a submit can create
 * its workflow and then fail, so a missing submittedAt line proves nothing). --no-result-ok=<ids>
 * lets named files through; first confirm the orchestrator has no unfinished workflow tagged
 * `model-scan` whose metadata.fileId is that file. The override is part of the fingerprint. The row it
 * replaces goes to --undo (a new file each run) before the write, in the snapshot's shape, so a
 * restore can be undone the same way. Then the caches and search entry a scan result refreshes are
 * refreshed. A failed refresh exits 1; a new dry run and restore of that file finish it (the restore
 * writes the same fields again).
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/maintenance-rescan-restore.ts --snapshot=snapshot.jsonl --file=1,2
 *   pnpm run tsscript scripts/oneoffs/maintenance-rescan-restore.ts --snapshot=snapshot.jsonl --file=1,2 \
 *     --undo=undo.jsonl --expect=1:<fingerprint>,2:<fingerprint> --execute --target=production
 *   Add --no-result-ok=2 to both runs for a file with no recorded result (see above).
 */
import { createHash } from 'crypto';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbRead, dbWrite } from '~/server/db/client';
import { dataForModelsCache } from '~/server/redis/caches';
import { resourceDataCache } from '~/server/redis/resource-data.redis';
import { modelsSearchIndex } from '~/server/search-index';
import { deleteFilesForModelVersionCache } from '~/server/services/model-file.service';
import { MAINTENANCE_RESULT_TTL_SECONDS } from '~/server/services/model-file-scan.service';
import { bustOrchestratorModelCache } from '~/server/services/orchestrator/models';
import { bustVersionScannedFileAirs } from '~/server/services/orchestrator/scanned-file-airs';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  laterScanWarning,
  parseExpect,
  readSnapshot,
  restoreFingerprint,
  restoreRefusal,
  type SavedRow,
} from './maintenance-rescan-restore.lib';
import { readCurrent, restoreFile } from './maintenance-rescan-restore.queries';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');

const digest = (value: unknown) =>
  value === null || value === undefined
    ? null
    : createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
const summary = (row: SavedRow) => ({
  virus: row.virusScanResult,
  virusMessage: row.virusScanMessage,
  pickle: row.pickleScanResult,
  pickleMessage: row.pickleScanMessage,
  scannedAt: row.scannedAt,
  hashes: Object.fromEntries(row.hashes.map((h) => [h.type, h.hash])),
  headerData: digest(row.headerData),
  rawScanResult: digest(row.rawScanResult),
});

/** When the rescan's result was recorded, from its key's remaining TTL; null when there is none. */
async function rescanResultRecordedAt(fileId: number) {
  const ttl = await redis.ttl(
    `${REDIS_KEYS.WEBHOOKS.MODEL_FILE_MAINTENANCE_RESCAN_RESULT}:${fileId}`
  );
  if (ttl < 0) return null;
  return new Date(Date.now() - (MAINTENANCE_RESULT_TTL_SECONDS - ttl) * 1000);
}

/** The refreshes applyScanOutcome runs after a scan write. Returns what failed. */
async function refresh(modelVersionId: number) {
  const version = await dbRead.modelVersion.findUnique({
    where: { id: modelVersionId },
    select: { modelId: true, baseModel: true, model: { select: { type: true } } },
  });
  const steps: [string, () => Promise<unknown>][] = [
    ['files cache', () => deleteFilesForModelVersionCache(modelVersionId)],
    ['resource data cache', () => resourceDataCache.bust([modelVersionId])],
    ['orchestrator model cache', () => bustOrchestratorModelCache(modelVersionId)],
  ];
  if (version)
    steps.push(
      [
        'search index',
        () =>
          modelsSearchIndex.queueUpdate([
            { id: version.modelId, action: SearchIndexUpdateQueueAction.Update },
          ]),
      ],
      ['model data cache', () => dataForModelsCache.refresh(version.modelId)],
      ['scanned file AIRs', () => bustVersionScannedFileAirs(modelVersionId, version)]
    );
  const failed: string[] = version ? [] : ['version not found'];
  for (const [name, run] of steps)
    await run().catch((e) => failed.push(`${name}: ${(e as Error).message ?? String(e)}`));
  return failed;
}

async function main() {
  const snapshotPath = flag('snapshot');
  const fileIds = (flag('file') ?? '').split(',').filter(Boolean).map(Number);
  if (!snapshotPath || !fileIds.length) throw new Error('--snapshot and --file are required');
  if (fileIds.some((id) => !Number.isInteger(id) || id <= 0))
    throw new Error('--file must be a comma list of file ids');
  if (new Set(fileIds).size !== fileIds.length) throw new Error('--file lists an id twice');
  const noResultOk = new Set((flag('no-result-ok') ?? '').split(',').filter(Boolean).map(Number));
  const stray = [...noResultOk].filter((id) => !fileIds.includes(id));
  if (stray.length) throw new Error(`--no-result-ok names ${stray.join(', ')}, not in --file`);
  const undoPath = flag('undo');
  const expected = parseExpect(flag('expect'));
  if (execute) {
    const refusals: string[] = [];
    const target = flag('target');
    const database = resolveDatabaseEnvironment();
    if (target !== 'production' && target !== 'non-production')
      refusals.push('--target must be production or non-production');
    if (target !== database) refusals.push(`--target=${target} but the database is ${database}`);
    if (!undoPath) refusals.push('--undo is required with --execute');
    // A line written for a restore that then failed would shadow a later real one in a reused file.
    else if (existsSync(undoPath)) refusals.push(`--undo=${undoPath} exists; give a new file`);
    const missing = fileIds.filter((id) => !expected.has(id));
    if (missing.length) refusals.push(`no --expect fingerprint for ${missing.join(', ')}`);
    if (refusals.length) throw new Error(`Refusing to restore:\n- ${refusals.join('\n- ')}`);
  }

  const saved = readSnapshot(readFileSync(snapshotPath, 'utf8'));
  const current = new Map((await readCurrent(dbRead, fileIds)).map((row) => [row.id, row]));
  const report: (Record<string, unknown> & { fileId: number; fingerprint: string | null })[] = [];
  let failed = false;
  for (const fileId of fileIds) {
    const line = saved.get(fileId);
    const now = current.get(fileId);
    const recordedAt = await rescanResultRecordedAt(fileId);
    const refused =
      restoreRefusal(line, now) ??
      (!noResultOk.has(fileId) && !recordedAt
        ? 'no recorded rescan result; check no scan is in flight, then --no-result-ok'
        : undefined);
    const entry = {
      fileId,
      fingerprint:
        now && line?.row ? restoreFingerprint(now, line.row, noResultOk.has(fileId)) : null,
      ...(noResultOk.has(fileId) && { noResultOk: true }),
      warning: now ? laterScanWarning(now.scannedAt, recordedAt) : undefined,
      current: now ? summary(now) : null,
      saved: line?.row ? { at: line.at, ...summary(line.row) } : null,
    };
    if (refused || !execute || !line?.row) {
      report.push({ ...entry, result: refused ? `refused: ${refused}` : 'would restore' });
      if (refused) failed = true;
      continue;
    }
    const outcome = await restoreFile(
      dbWrite,
      line.row,
      expected.get(fileId) as string,
      (row) =>
        appendFileSync(
          undoPath as string,
          JSON.stringify({ fileId, at: new Date().toISOString(), row }) + '\n'
        ),
      noResultOk.has(fileId)
    );
    if ('refused' in outcome) {
      report.push({ ...entry, result: `refused: ${outcome.refused}` });
      failed = true;
      continue;
    }
    const refreshFailed = await refresh(outcome.restored.modelVersionId);
    if (refreshFailed.length) failed = true;
    report.push({ ...entry, result: 'restored', refreshFailed });
  }

  console.log(JSON.stringify({ mode: execute ? 'execute' : 'dry-run', files: report }, null, 2));
  const fingerprints = report
    .filter((r) => r.fingerprint && r.result === 'would restore')
    .map((r) => `${r.fileId}:${r.fingerprint}`);
  if (!execute && fingerprints.length) console.log(`--expect=${fingerprints.join(',')}`);
  if (failed) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode ?? 0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
