import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  reconcileCdnAccess,
  retractHardDeletes,
  retryTakedownPersists,
  syncCdnAccess,
} from '~/server/services/cdn-access.service';
import { createJob } from './job';

// Both default-off: isFlipt is false for an unknown flag or an unreachable Flipt. While off, the
// triggers keep queueing and the queue drains once the flag is turned on.
export const cdnAccessSync = createJob('cdn-access-sync', '* * * * *', async () => {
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
});

export const cdnAccessReconcile = createJob('cdn-access-reconcile', '40 4 * * *', async () => {
  if (!(await isFlipt(FLIPT_FEATURE_FLAGS.CDN_ACCESS_SYNC))) return { reason: 'flag-off' };
  return reconcileCdnAccess();
});
