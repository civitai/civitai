import { runDailyChallengeCoverTick } from '~/server/games/daily-challenge/challenge-cover-gen';
import { createJob } from './job';

/** Generated covers for system dailies (challenge-cover-gen.ts). Idle while its flag is off. */
export const dailyChallengeCoverJob = createJob(
  'daily-challenge-cover',
  '*/15 * * * *',
  () => runDailyChallengeCoverTick(),
  // Lapses before the next 900s trigger, so a wedged tick cannot hold the job off. A slow tick may
  // overlap the next one; each state move only applies from the status its tick read.
  { lockExpiration: 840 }
);
