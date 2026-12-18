import { runDailyChallengeCoverTick } from '~/server/games/daily-challenge/challenge-cover-gen';
import { createJob } from './job';

/** Generated covers for system dailies (challenge-cover-gen.ts). Idle while its flag is off. */
export const dailyChallengeCoverJob = createJob(
  'daily-challenge-cover',
  '*/15 * * * *',
  () => runDailyChallengeCoverTick(),
  // Under the 900s cron, so a tick cannot overlap itself; the state moves are guarded either way.
  { lockExpiration: 840 }
);
