/**
 * Lists the Pending model files clearSizeLimitedVirusScans would clear and, with --execute, clears
 * the named ones through it. Removed with /api/admin/temp/clear-size-limited-virus-scans once the
 * run has been read back.
 *
 * Usage:
 *   pnpm run tsscript scripts/oneoffs/clear-size-limited-virus-scans.ts            # dry run
 *   pnpm run tsscript scripts/oneoffs/clear-size-limited-virus-scans.ts --execute --target=production --file-ids=a,b
 *
 * Options:
 *   --execute     Write. Without it nothing is written.
 *   --target=T    Required with --execute: production or non-production, and it must match the
 *                 DATABASE_ENVIRONMENT this run is configured for.
 *   --file-ids=a,b  Only these files (still subject to the selection). Required with --execute,
 *                 at most 50.
 */
import { unverifiedVirusScanCandidates } from '@civitai/db-queries/model-file-scan';
import { resolveDatabaseEnvironment } from '~/env/database-target';
import { kyselyRead } from '~/server/db/kyselyDb';
import { storedScanClearedPastSizeLimit } from '~/server/services/model-file-scan.service';
import {
  clearSizeLimitedVirusScans,
  clearSizeLimitedVirusScansSchema,
  MAX_SIZE_LIMITED_CLEAR_FILES,
} from '~/server/services/size-limited-virus-scan.service';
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
    if (!fileIds) throw new Error('--file-ids is required with --execute');
    if (fileIds.length > MAX_SIZE_LIMITED_CLEAR_FILES)
      throw new Error(`--execute takes at most ${MAX_SIZE_LIMITED_CLEAR_FILES} --file-ids`);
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

  // The same refusals as the route: every named file must be clearable, at most 50 of them.
  const result = await clearSizeLimitedVirusScans(
    clearSizeLimitedVirusScansSchema.parse({ fileIds, dryRun: false, maxCleared: fileIds!.length })
  );
  console.log(result);
  await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
  if (result.refused || result.failed.length) throw new Error('Not every named file was cleared');
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
