/**
 * Settles the virus verdict of model files the virus scanner skipped only for their size, from the
 * scan result already stored: no rescan. A Pending, non-Training-Data file with a Success pickle
 * verdict qualifies when its stored `rawScanResult` passes `storedScanClearedPastSizeLimit`: the
 * clam step's only alerts are `Heuristics.Limits.Exceeded.MaxFileSize`, and the pickle step read the
 * file or skipped it as safetensors. Each goes through applyScanOutcome as the scan webhook would
 * have written it, which writes virusScanResult Success and scannedAt and refreshes the version's
 * caches, search entry and generation coverage. rawScanResult, the pickle verdict and the hashes are
 * left as they are. A cleared file is no longer Pending, so a second run finds nothing.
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
import { kyselyRead } from '~/server/db/kyselyDb';
import {
  applyScanOutcome,
  storedScanClearedPastSizeLimit,
} from '~/server/services/model-file-scan.service';
import { idFilter } from './rescan-unread-pickle-files.lib';

const args = process.argv.slice(2);
const flag = (name: string) => args.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const execute = args.includes('--execute');
const { fileIds } = idFilter(flag('file-ids'));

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

  const failed: { id: number; reason: string }[] = [];
  for (const { id, modelVersionId } of clearable) {
    try {
      await applyScanOutcome({
        fileId: id,
        modelVersionId,
        virusUnverified: true,
        virusSizeLimited: true,
      });
    } catch (e) {
      failed.push({ id, reason: (e as Error).message ?? String(e) });
    }
  }
  console.log({ applied: clearable.length - failed.length, failed });
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
