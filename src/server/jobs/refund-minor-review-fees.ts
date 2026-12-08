import { refundDueMinorReviewFees } from '~/server/services/image-owner-minor.service';
import { createJob } from './job';

/** Refunds paid minor-flag review requests a moderator released, or left unruled too long. */
export const refundMinorReviewFeesJob = createJob('refund-minor-review-fees', '*/10 * * * *', () =>
  refundDueMinorReviewFees()
);
