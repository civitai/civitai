/**
 * Runbook: run once, straight after deploy, once the scanClearVersion column is applied. Walks every
 * live Feature Pages comment in id order and records as cleared each whose current text scanned
 * clean (author in standing). Until it finishes, a moderator unhide of an older clean comment is
 * held as `scanning`. Prints counts: `unsettled` rows are cleared later by the verdict path or the
 * sweep's backstop as their scans land.
 *
 * Usage:
 *   pnpm run tsscript scripts/feature-pages/backfill-scan-clear.ts
 */
import { backfillFpScanClears } from '~/server/services/feature-pages/mirror.service';

backfillFpScanClears()
  .then((counts) => {
    console.log(JSON.stringify(counts));
    process.exit(0);
  })
  .catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
