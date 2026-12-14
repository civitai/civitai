import { purgeReviewVectors } from '@civitai/db-queries/review-vector-set';
import { kyselyWrite } from '~/server/db/kyselyDb';
import { createJob } from './job';

/**
 * The review vector set's retention, kept here rather than in event-engine's review-set process
 * because that process runs only while REVIEW_VECTOR_SET_ENABLED is on.
 */
export const reviewVectorPurgeJob = createJob('review-vector-purge', '23 4 * * *', async () => {
  const result = await purgeReviewVectors(kyselyWrite);
  return result ?? { skipped: 'table not applied' };
});
