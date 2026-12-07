import { createJob, getJobDate } from './job';
import { dbWrite } from '~/server/db/client';
import { syncOnDemandRunStrategies } from '~/server/services/partner-run-strategy';

export const addOnDemandRunStrategiesJob = createJob(
  'add-on-demand-run-strategies',
  '33 * * * *',
  async () => {
    const [lastRun, setLastRun] = await getJobDate('add-on-demand-run-strategies');

    await dbWrite.$transaction((tx) => syncOnDemandRunStrategies(tx, lastRun), {
      timeout: 3 * 60 * 1000,
    });

    await setLastRun();
  }
);
