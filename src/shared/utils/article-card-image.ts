import type { DB } from '@civitai/db-schema/kysely';
import type { Selectable } from 'kysely';
import { NsfwLevel } from '~/server/common/enums';
import { isRestrictedImage } from '~/shared/utils/restricted-image';

/**
 * An image (an article cover or banner, a profile cover) as anyone but its owner and moderators
 * may see it: only once it is scanned, rated, not awaiting review and carrying no block reason, and
 * never a mature image made with a restricted base model. With the Scanned and level checks, the
 * block-reason check makes this reject every image `hasBlockMarker` marks.
 */
export function servableArticleImage<
  T extends Pick<
    Selectable<DB['Image']>,
    'ingestion' | 'needsReview' | 'nsfwLevel' | 'modelRestricted' | 'blockedFor'
  >
>(image: T | null | undefined): T | null {
  return image &&
    image.ingestion === 'Scanned' &&
    image.nsfwLevel !== 0 &&
    image.nsfwLevel !== NsfwLevel.Blocked &&
    !image.needsReview &&
    image.blockedFor == null &&
    !isRestrictedImage(image)
    ? image
    : null;
}
