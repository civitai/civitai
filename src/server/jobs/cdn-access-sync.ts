import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import {
  countMissingAccessRows,
  reconcileCdnAccess,
  retractHardDeletes,
  retryTakedownPersists,
  syncCdnAccess,
} from '~/server/services/cdn-access.service';
import { retryRetractedEdgePurges } from '~/server/services/retracted-edge-purge';
import { createJob } from './job';

// Both default-off: isFlipt is false for an unknown flag or an unreachable Flipt. While off, the
// triggers keep queueing and the queue drains once the flag is turned on. The edge purge queue drains
// either way.
export const cdnAccessSync = createJob(
  'cdn-access-sync',
  '* * * * *',
  async () => {
    const busySince = Date.now();
    // The edge purge drain runs even when a step before it throws; that throw still fails the run.
    const [steps] = await Promise.allSettled([syncAndRetract()]);
    // Its own failure, a missing table included, never costs the run above its stats.
    const edgePurgeRetries = await retryRetractedEdgePurges({ busySince }).catch(
      (error: unknown) => {
        logToAxiom({
          type: 'error',
          name: 'cdn-access-edge-purge-retry-failed',
          message: 'the edge purge retry failed this run',
          error: safeError(error),
        });
        return 'failed' as const;
      }
    );
    if (steps.status === 'rejected') throw steps.reason;
    return { ...steps.value, edgePurgeRetries };
  },
  // The purge pace is kept per process, so a second run beside a long one would double it.
  { keepLockOnDisconnect: true }
);

async function syncAndRetract() {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.CDN_ACCESS_SYNC))) return { reason: 'flag-off' };
  const sync = await syncCdnAccess();
  const persistRetries = await retryTakedownPersists();
  // After every takedown, and not while the image server is shedding load.
  const hardDeletes = !(await isFlipt(FLIPT_FEATURE_FLAGS.CDN_ACCESS_RETRACT_HARD_DELETES))
    ? 'flag-off'
    : sync.throttled || persistRetries.throttled
    ? 'throttled'
    : sync.deferred
    ? 'takedowns-deferred'
    : await retractHardDeletes();
  if (hardDeletes === 'takedowns-deferred')
    logToAxiom({
      type: 'info',
      name: 'cdn-access-hard-deletes-skipped',
      message: 'hard-delete retractions skipped: takedown retractions were deferred this run',
      deferred: sync.deferred,
    });
  return { ...sync, persistRetries, hardDeletes };
}

export const cdnAccessReconcile = createJob('cdn-access-reconcile', '40 4 * * *', async () => {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.CDN_ACCESS_SYNC))) return { reason: 'flag-off' };
  const totals = await reconcileCdnAccess();
  // Count only, and never at the cost of the pass above.
  const missing = await countMissingAccessRows().catch((error: unknown) => {
    logToAxiom({
      type: 'error',
      name: 'cdn-access-missing-rows-failed',
      message: 'the count of blocked images without an access row failed',
      error: safeError(error),
    });
    return 'failed' as const;
  });
  if (missing !== 'failed')
    logToAxiom({
      type: 'info',
      name: 'cdn-access-missing-rows',
      message: 'blocked images without an access row',
      payload: missing,
    });
  return { ...totals, missing };
});
