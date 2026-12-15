import { imageStore } from '~/store/image.store';
import {
  STAYS_BLOCKED,
  type ImageModerationCounts,
} from '~/components/Image/UnblockImage/unblockModeration';
import { showErrorNotification, showWarningNotification } from '~/utils/notifications';

/** The badge's `image.moderate` callbacks: the image is marked moderated only once the moderation
 *  lands, and a refusal (an image withheld from this moderator) is shown rather than dropped. */
export const needsReviewModeration = (
  imageId: number,
  notify = showErrorNotification,
  warn = showWarningNotification
) => ({
  // A block answers only once it has committed (a held removal is a 409), so a success is blocked.
  onSuccess: (
    counts: ImageModerationCounts,
    { reviewAction }: { reviewAction: 'block' | 'unblock' }
  ) => {
    const kept = !!counts?.kept;
    const blocked = reviewAction === 'block' || kept;
    imageStore.setImage(imageId, { needsReview: null, ingestion: blocked ? 'Blocked' : 'Scanned' });
    if (kept) warn({ message: STAYS_BLOCKED });
  },
  onError: (error: { message: string }) =>
    notify({ title: 'Image not moderated', error: new Error(error.message) }),
});
