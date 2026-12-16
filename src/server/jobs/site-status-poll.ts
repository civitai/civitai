import { pollSiteStatus } from '~/server/services/site-status.service';
import { createJob } from './job';

// The run-jobs lock makes one pod the poller per tick.
export const siteStatusPoll = createJob('site-status-poll', '* * * * *', pollSiteStatus, {
  lockExpiration: 50,
});
