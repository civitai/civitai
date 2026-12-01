import { runTreeFarmLine } from '~/server/events/tree-farm/line.service';
import { createJob } from './job';

// Only path that generates trees; a no-op unless the dark `treeFarm2026Line` switch is on.
export const treeFarmLineJob = createJob('tree-farm-line', '* * * * *', async () =>
  runTreeFarmLine()
);
