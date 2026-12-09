import { sweepNoSourceUploads } from '~/server/services/image-search-upload.service';
import { createJob } from './job';

export const searchUploadNoSourceSweep = createJob(
  'search-upload-no-source-sweep',
  '* * * * *',
  () => sweepNoSourceUploads()
);
