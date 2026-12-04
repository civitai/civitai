import { createJob } from './job';
import { runCrucibleStartingImageReview } from '~/server/services/crucible-starting-image-review';

export const crucibleStartingImageReviewJob = createJob(
  'crucible-starting-image-review',
  '*/5 * * * *',
  () => runCrucibleStartingImageReview(),
  { lockExpiration: 15 * 60 }
);
