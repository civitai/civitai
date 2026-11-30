import { logToAxiom } from '~/server/logging/client';
import { resumeStampBackfillRuns } from '~/server/services/apps/storage-stamp-backfill.service';
import { createJob } from './job';

/**
 * APP STORAGE STAMP BACKFILL, the standing sweep: (re)opens a run for each declared collection of
 * every app with `app-blocks-storage-stamp-backfill` on that holds an unstamped production document,
 * then stamps them, a bounded batch per tick (`resumeStampBackfillRuns`). FAIL-OPEN: an error is logged and the next
 * tick retries.
 */
export const runStorageStampBackfillJob = createJob(
  'run-storage-stamp-backfill',
  '37 * * * *',
  async (jobContext) => {
    try {
      const result = await resumeStampBackfillRuns({
        checkIfCanceled: () => jobContext.checkIfCanceled(),
      });
      if (result.advanced > 0 || result.reserved > 0 || result.paused > 0) {
        logToAxiom(
          { name: 'run-storage-stamp-backfill', type: 'info', payload: result },
          'app-blocks'
        );
      }
      return result;
    } catch (error) {
      logToAxiom(
        {
          name: 'run-storage-stamp-backfill',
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
