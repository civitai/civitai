import { createJob } from './job';
import { kyselyWrite } from '~/server/db/kyselyDb';
import {
  reconcileDelegateAttempts,
  sweepDelegateAttempts,
} from '~/server/services/blocks/delegate-reconcile.service';

// Not gated on the delegate flag: turning delegates off must not strand their attempts.

export const reconcileDelegateAttemptsJob = createJob(
  'block-delegate-reconcile',
  '* * * * *',
  async () => reconcileDelegateAttempts(kyselyWrite)
);

export const sweepDelegateAttemptsJob = createJob('block-delegate-sweep', '*/5 * * * *', async () =>
  sweepDelegateAttempts(kyselyWrite)
);
