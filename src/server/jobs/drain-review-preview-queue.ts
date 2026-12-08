import { createJob } from './job';

/**
 * Starts queued review-preview builds while platform build slots are free (review-autodeploy
 * .service). Builds settling and teardowns drain the queue too; this run catches a slot freed any
 * other way (a stale build, an approve or reject of a building request) and a drain that failed.
 *
 * First it keeps the build gate moving (`maintainReviewBuildGate`): a review build whose callback
 * never came is failed and retried, due automatic retries are queued, and builds deferred for the
 * author's daily allowance try again. Without this a request could wait unverified forever.
 */
export const drainReviewPreviewQueueJob = createJob(
  'drain-review-preview-queue',
  '* * * * *',
  async () => {
    const { drainReviewPreviewQueue, maintainReviewBuildGate } = await import(
      '~/server/services/blocks/review-autodeploy.service'
    );
    const gate = await maintainReviewBuildGate();
    const drain = await drainReviewPreviewQueue();
    return { ...drain, ...gate };
  }
);
