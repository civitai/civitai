import { logToAxiom } from '~/server/logging/client';
import { resumeStorageEraseRuns } from '~/server/services/apps/storage-erase-run.service';
import { createJob } from './job';

/**
 * APP STORAGE ERASE — the 30-day retention sweep. Approving a version whose migration plan erases
 * a field records an erase run due 30 days later (`app_storage_erase_runs`); this job claims the
 * due runs and deletes the erased fields from the app's production documents still stored as they
 * were written before that approve (`storage-erase-run.service.ts`). Bounded per invocation (a few
 * runs, a fixed page budget each); a run left behind continues on the next tick. Runs of an app
 * the erase flag (`app-blocks-storage-erase`) is off for are not claimed and are counted as
 * `paused`. Hourly: a due run waits at most that long, and with nothing due the job is one
 * indexed read. FAIL-OPEN like the sibling run job: an error is logged and the next run retries.
 */
export const runStorageErasuresJob = createJob(
  'run-storage-erasures',
  '23 * * * *',
  async (jobContext) => {
    try {
      const result = await resumeStorageEraseRuns({
        checkIfCanceled: () => jobContext.checkIfCanceled(),
      });
      if (result.advanced > 0 || result.paused > 0) {
        logToAxiom({ name: 'run-storage-erasures', type: 'info', ...result }, 'app-blocks');
      }
      return result;
    } catch (error) {
      logToAxiom(
        {
          name: 'run-storage-erasures',
          type: 'error',
          message: (error as Error)?.message,
          stack: (error as Error)?.stack,
        },
        'app-blocks'
      );
      return { error: true as const };
    }
  }
);
