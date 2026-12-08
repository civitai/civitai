import {
  MINOR_REVIEW_REFUND_CATCH_UP_DAYS,
  refundDueMinorReviewFees,
} from '~/server/services/image-owner-minor.service';
import { createJob } from './job';

/** Refunds paid minor-flag review requests a moderator released, or left unruled too long. */
export const refundMinorReviewFeesJob = createJob('refund-minor-review-fees', '*/10 * * * *', () =>
  refundDueMinorReviewFees()
);

/** Once a day, the same over a wider window: refunds that kept failing or that a job outage missed. */
export const refundMinorReviewFeesCatchUpJob = createJob(
  'refund-minor-review-fees-catch-up',
  '17 4 * * *',
  () => refundDueMinorReviewFees(undefined, { lookbackDays: MINOR_REVIEW_REFUND_CATCH_UP_DAYS })
);
