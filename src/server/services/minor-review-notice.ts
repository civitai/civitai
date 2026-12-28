import { minorReviewAnsweredNotification } from '@civitai/shared/minor-review-activity';
import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import { NotificationCategory } from '~/server/common/enums';
import { createNotification } from '~/server/services/notification.service';
import { getBaseUrl } from '~/server/utils/url-helpers';

/** Tells each image's owner that a minor-queue ruling made by an unblock answered their review request:
 *  the flag was kept, with the date they may ask again, or removed. Best-effort: createNotification
 *  logs and swallows a failed send. */
export async function notifyMinorReviewsAnswered(
  answered: { imageId: number; ownerId: number; kept: boolean; nsfwLevel: number }[]
) {
  const ruledAt = new Date();
  await Promise.all(
    answered
      .filter(({ ownerId }) => !isFeedbackCaptureOwner(ownerId))
      .map(({ imageId, ownerId, kept, nsfwLevel }) =>
        createNotification({
          userId: ownerId,
          category: NotificationCategory.Moderation,
          ...minorReviewAnsweredNotification({
            imageId,
            kept,
            ruledAt,
            nsfwLevel,
            redBaseUrl: getBaseUrl('red'),
          }),
        })
      )
  );
}
