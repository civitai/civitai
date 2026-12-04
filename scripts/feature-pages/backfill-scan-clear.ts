/**
 * Runbook: after the scanClearVersion column is applied, runs the Feature Pages sweep until its
 * cursor has wrapped twice (the first lap may start where the cron left it), recording as cleared
 * each comment whose current text scanned clean (author in standing). A pass takes unsettled rows
 * first, so while 2,000 or more are unsettled it reaches no settled row and clears nothing: check
 * that count before trusting a run that cleared 0. Each pass also re-queues missing scans, as the
 * cron does.
 *
 * Usage:
 *   pnpm run tsscript scripts/feature-pages/backfill-scan-clear.ts
 */
import { runFpSweep } from '~/server/services/feature-pages/mirror.service';

const MAX_PASSES = 1_000;

async function main() {
  let cleared = 0;
  let requeued = 0;
  let wraps = 0;
  for (let pass = 1; pass <= MAX_PASSES; pass++) {
    const result = await runFpSweep({ backfill: true });
    if ('migrated' in result) throw new Error('FeaturePageCommentMirror is not migrated');
    cleared += result.cleared;
    requeued += result.requeued;
    if (result.wrapped && ++wraps === 2) return { passes: pass, cleared, requeued };
  }
  throw new Error(`the sweep cursor did not wrap twice in ${MAX_PASSES} passes`);
}

main()
  .then((result) => {
    console.log(JSON.stringify(result));
    process.exit(0);
  })
  .catch((error) => {
    console.error((error as Error).message);
    process.exit(1);
  });
