import { runAutoHangTick } from '~/server/events/tree-farm/auto-hang.service';
import { createJob } from './job';

// Civchan. A no-op unless the dark `treeFarm2026AutoHangRun` and `treeFarm2026Line` switches are on.
export const treeFarmAutoHangJob = createJob(
  'tree-farm-auto-hang',
  '* * * * *',
  async () => runAutoHangTick(),
  // Keep the lock if the caller disconnects: an overlapping tick would spend the same hour's budget.
  { keepLockOnDisconnect: true }
);
