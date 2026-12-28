import { sweepQuantShares } from '~/server/services/quant-share.service';
import { createJob } from './job';

export const quantShareSweepJob = createJob('quant-share-sweep', '17 4 * * *', async () => {
  return sweepQuantShares();
});
