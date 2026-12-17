import {
  MINOR_FLAG_KEPT_NOTICE,
  MINOR_FLAG_REMOVED_NOTICE,
} from '@civitai/shared/minor-review-activity';
import { isFeedbackCaptureOwner } from '@civitai/shared/feedback-capture';
import { NotificationCategory } from '~/server/common/enums';
import { logToAxiom } from '~/server/logging/client';
import { createNotification } from '~/server/services/notification.service';

/** Tells each image's owner that a minor-queue ruling made by an unblock answered their review request:
 *  the flag was kept, with the date they may ask again, or removed. The same notice, and key, as the
 *  moderator app's accept sends. Best-effort. */
export async function notifyMinorReviewsAnswered(
  answered: { imageId: number; ownerId: number; kept: boolean }[]
) {
  const ruledAt = new Date();
  await Promise.all(
    answered
      .filter(({ ownerId }) => !isFeedbackCaptureOwner(ownerId))
      .map(({ imageId, ownerId, kept }) => {
        const type = kept ? MINOR_FLAG_KEPT_NOTICE : MINOR_FLAG_REMOVED_NOTICE;
        return createNotification({
          userId: ownerId,
          type,
          category: NotificationCategory.Moderation,
          key: `${type}:${imageId}:${ruledAt.toISOString()}`,
          details: { imageId, ruledAt: ruledAt.toISOString() },
        }).catch((error) =>
          logToAxiom({
            name: 'unblock-images',
            type: 'error',
            message: 'Could not notify the owner that a minor review was answered',
            data: { imageId, error: error.message },
          })
        );
      })
  );
}
