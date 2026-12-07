import { createJob } from './job';
import { kyselyWrite } from '~/server/db/kyselyDb';
import {
  isRecipeRunnerLoopOn,
  liveRecipeRunnerLoopDeps,
  runRecipeRunnerLoop,
} from '~/server/services/blocks/recipe-runner-loop.service';
import {
  reconcileRunnerAttempts,
  sweepRunnerAttempts,
} from '~/server/services/blocks/runner-reconcile.service';

// Not gated on the offline-grant flag: turning runners off must not strand their reservations.

export const reconcileRunnerAttemptsJob = createJob(
  'recipe-runner-reconcile',
  '* * * * *',
  async () => reconcileRunnerAttempts(kyselyWrite)
);

export const sweepRunnerAttemptsJob = createJob('recipe-runner-sweep', '*/5 * * * *', async () =>
  sweepRunnerAttempts(kyselyWrite)
);

// A tick can outlast the scheduler's request; keeping the lock stops a second tick overlapping it.
export const recipeRunnerLoopJob = createJob(
  'recipe-runner-loop',
  '*/2 * * * *',
  async () => {
    if (!(await isRecipeRunnerLoopOn())) return;
    const deps = liveRecipeRunnerLoopDeps(kyselyWrite);
    if (!deps) return;
    return runRecipeRunnerLoop(deps);
  },
  { lockExpiration: 20 * 60, keepLockOnDisconnect: true }
);
