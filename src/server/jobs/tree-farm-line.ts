import { runTreeFarmLine } from '~/server/events/tree-farm/line.service';
import { createJob } from './job';

// Holiday Tree Farm: ships full trees, refills the line, collects and submits tree generation.
// A no-op unless the dark `treeFarm2026Line` switch is on. Ship-on-read in getLine does the timely
// shipping while the event page is open; this is the backstop and the only generation path.
export const treeFarmLineJob = createJob('tree-farm-line', '* * * * *', async () =>
  runTreeFarmLine()
);
