import { imageStore } from '~/store/image.store';
import { showWarningNotification } from '~/utils/notifications';

/** Absent while a web release rolls out: an older server answers `image.moderate` with nothing. */
export type ImageModerationCounts = { restored?: number; kept?: number } | null | undefined;

/** An accepted unblock can leave the image blocked: its owner is deleted, or a rule blocks it. */
export const STAYS_BLOCKED = 'This image stays blocked.';

/** Shows what an `image.moderate` unblock did to the image; returns whether it was restored. */
export function applyUnblock(
  imageId: number,
  counts: ImageModerationCounts,
  warn = showWarningNotification
) {
  if (counts?.kept) {
    warn({ message: STAYS_BLOCKED });
    return false;
  }
  imageStore.setImage(imageId, { ingestion: 'Scanned', blockedFor: undefined });
  return true;
}
