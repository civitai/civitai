import { sweepQuantShares } from '~/server/services/quant-share.service';
import { createJob } from './job';

/** Daily: delists long-expired shared quants and re-checks the ones past their expiry. */
export const quantShareSweepJob = createJob('quant-share-sweep', '17 4 * * *', async () => {
  return sweepQuantShares();
});
