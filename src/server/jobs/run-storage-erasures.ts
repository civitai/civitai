import { logToAxiom } from '~/server/logging/client';
import { resumeStorageEraseRuns } from '~/server/services/apps/storage-erase-run.service';
import { createJob } from './job';

/**
 * APP STORAGE ERASE — the retention sweep: claims the erase runs that are due
 * (APP_STORAGE_ERASE_RETENTION_DAYS after their approve) and purges them, a bounded batch per
 * tick (`resumeStorageEraseRuns`). Hourly. FAIL-OPEN: an error is logged and the next tick retries.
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
