import { ImageIngestionStatus, MediaType } from '~/shared/utils/prisma/enums';
import { isImageShownBlocked } from '~/shared/utils/image-blocked';

export type MoreLikeThisAnchor = {
  ingestion?: ImageIngestionStatus | string | null;
  blockedFor?: string | null;
  minor?: boolean | null;
  poi?: boolean | null;
};

/**
 * Images "more like this" can't search from, for every viewer and browsing level. Stricter than
 * Remix's `getEngineRefusal`, which refuses an unscanned image only in the mature tier: here every
 * unscanned image is refused.
 */
export function isMoreLikeThisRefused(image: MoreLikeThisAnchor) {
  if (isImageShownBlocked(image)) return true;
  if (image.minor || image.poi) return true;
  return image.ingestion != null && image.ingestion !== ImageIngestionStatus.Scanned;
}

/** An image "more like this" can search from: an image (only images are embedded), not refused. */
export function isMoreLikeThisAnchor(
  image: MoreLikeThisAnchor & { type: MediaType | `${MediaType}` }
) {
  return image.type === MediaType.image && !isMoreLikeThisRefused(image);
}
