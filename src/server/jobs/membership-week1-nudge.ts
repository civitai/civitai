import { ensureFliptInitialized } from '~/server/flipt/client';
import { runMembershipWeek1Nudge } from '~/server/services/membership-week1.service';
import { createJob } from './job';

export const membershipWeek1Nudge = createJob(
  'membership-week1-nudge',
  '0 16 * * *',
  async ({ checkIfCanceled }) => {
    await ensureFliptInitialized();
    return runMembershipWeek1Nudge({ checkIfCanceled });
  },
  { lockExpiration: 30 * 60, keepLockOnDisconnect: true }
);
