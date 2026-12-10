import { createJob } from '~/server/jobs/job';
import {
  sweepUploadSources,
  UPLOAD_SOURCE_RUN_BUDGET_MS,
} from '~/server/services/upload-source-sweep.service';

export const removeUploadSources = createJob(
  'remove-upload-sources',
  '40 * * * *',
  async (e) => sweepUploadSources(undefined, e.checkIfCanceled),
  // Past the run budget, so a second pod never sweeps the same batch.
  { lockExpiration: UPLOAD_SOURCE_RUN_BUDGET_MS / 1000 + 5 * 60 }
);
