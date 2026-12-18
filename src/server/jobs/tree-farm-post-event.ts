import { runTreeFarmPostEvent } from '~/server/events/tree-farm/post-event.service';
import { createJob } from './job';

// A no-op before ENDS_AT and while the dark `tree-farm-2026-post-event` switch is off.
export const treeFarmPostEventJob = createJob('tree-farm-post-event', '*/10 * * * *', async () =>
  runTreeFarmPostEvent()
);
