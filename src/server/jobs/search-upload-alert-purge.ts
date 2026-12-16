import { logToAxiom } from '~/server/logging/client';
import { isMissingTableError } from '~/server/services/blocks/missing-table-error';
import { purgeNoSourceRefusalAlerts } from '~/server/services/image-search-upload.service';
import { createJob } from './job';

/** Before the hand-applied migration the table does not exist: that run deletes nothing and succeeds. */
export const searchUploadAlertPurge = createJob(
  'search-upload-alert-purge',
  '41 4 * * *',
  async () => {
    try {
      return { deleted: await purgeNoSourceRefusalAlerts() };
    } catch (error) {
      if (!isMissingTableError(error)) throw error;
      logToAxiom({
        name: 'search-upload-alert-purge',
        type: 'info',
        message: 'table not applied yet',
      });
      return { deleted: 0, tableMissing: true };
    }
  }
);
