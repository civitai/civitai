/**
 * Re-derives the virus verdict of Pending model files from the scan result already stored, no
 * rescan. A file whose stored `rawScanResult` passes `storedScanClearedPastSizeLimit` goes through
 * applyScanOutcome as the scan webhook now writes it: virusScanResult Success, scannedAt, and the
 * version's caches, search entry and generation coverage refreshed. rawScanResult, the pickle
 * verdict and the hashes are left as they are. A cleared file is no longer Pending, so a second run
 * finds nothing.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/clear-size-limited-virus-scans.ts            # dry run
 *   pnpm run tsscript scripts/oneoffs/clear-size-limited-virus-scans.ts --execute --target=production
 *
 * Options:
 *   --execute     Write. Without it nothing is written.
 *   --target=T    Required with --execute: production or non-production, and it must match the
 *                 DATABASE_ENVIRONMENT this run is configured for.
 *   --file-ids=a,b  Only these files (still subject to the selection).
 */
import { unverifiedVirusScanCandidates } from '@civitai/db-queries/model-file-scan';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import {
  applyScanOutcome,
  storedScanClearedPastSizeLimit,
} from '~/server/services/model-file-scan.service';
import { idFilter } from './rescan-unread-pickle-files.lib';

const args = process.argv.slice(2);
// A misspelt flag must not widen an --execute run to every candidate.
const unknown = args.filter((a) => !/^(--execute|--target=.+|--file-ids=.+)$/.test(a));
if (unknown.length) throw new Error(`Unknown arguments: ${unknown.join(' ')}`);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
const { fileIds } = idFilter(flag('file-ids'));
// applyScanOutcome starts a tensor-summary read it does not await; exiting at once would cut it off.
const DRAIN_MS = 30_000;

async function main() {
  if (execute) {
    const target = flag('target');
    const database = resolveDatabaseEnvironment();
    if (target !== 'production' && target !== 'non-production')
      throw new Error('--target must be production or non-production');
    if (target !== database) throw new Error(`--target=${target} but the database is ${database}`);
  }

  const candidates = await unverifiedVirusScanCandidates(kyselyRead, { fileIds });
  const clearable = candidates.filter((row) => storedScanClearedPastSizeLimit(row.rawScanResult));
  const clearableIds = new Set(clearable.map((row) => row.id));
  console.log({
    candidates: candidates.length,
    clearable: clearable.map(({ id, modelVersionId }) => ({ id, modelVersionId })),
    notClearable: candidates.filter((row) => !clearableIds.has(row.id)).map((row) => row.id),
  });
  if (!execute)
    return console.log('Dry run: nothing written. Pass --execute --target=... to write.');

  const cleared: number[] = [];
  const skipped: number[] = [];
  const failed: { id: number; reason: string }[] = [];
  for (const { id, modelVersionId } of clearable) {
    try {
      // Judged again on the primary: the replica read above can be behind a reset or a rescan.
      const [current] = await unverifiedVirusScanCandidates(kyselyWrite, { fileIds: [id] });
      if (!current || !storedScanClearedPastSizeLimit(current.rawScanResult)) {
        skipped.push(id);
        continue;
      }
      await applyScanOutcome({
        fileId: id,
        modelVersionId,
        virusUnverified: true,
        virusSizeLimited: true,
      });
      const after = await kyselyWrite
        .selectFrom('ModelFile')
        .select('virusScanResult')
        .where('id', '=', id)
        .executeTakeFirst();
      (after?.virusScanResult === 'Success' ? cleared : skipped).push(id);
    } catch (e) {
      failed.push({ id, reason: (e as Error).message ?? String(e) });
    }
  }
  console.log({ cleared: cleared.length, skipped, failed });
  await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
