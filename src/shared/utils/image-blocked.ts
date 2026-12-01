import { BlockedReason } from '~/server/common/enums';
import { ImageIngestionStatus } from '~/shared/utils/prisma/enums';
import { stripBlockProvenanceMetadata } from '~/shared/utils/block-provenance-metadata';

/**
 * The block reasons that leave an image's media with its owner: a hold the owner clears by adding
 * metadata, not a safety block. An allow-list, so any other reason, including one added later,
 * refuses the owner the media.
 */
export const OWNER_MEDIA_EXEMPT_BLOCKS: readonly string[] = [BlockedReason.AiNotVerified];

/** Whether a block reason is one its owner can act on. Exact match: a combined value is not. */
export function isOwnerExemptBlock(blockedFor?: string | null): blockedFor is string {
  return blockedFor != null && OWNER_MEDIA_EXEMPT_BLOCKS.includes(blockedFor);
}

/** The block reason an image's owner may see: only one they can act on. */
export function ownerVisibleBlockedFor(blockedFor?: string | null): string | null {
  return isOwnerExemptBlock(blockedFor) ? blockedFor : null;
}

/** What `ownerVisibleNeedsReview` sends in place of any review reason but an appeal. */
export const OWNER_VISIBLE_REVIEW = 'review';

/**
 * The review hold a non-moderator may see: only that an image is held, or that it is under appeal,
 * which the owner filed. Readers branch on nothing else for them.
 */
export function ownerVisibleNeedsReview(needsReview?: string | null): string | null {
  if (needsReview == null) return null;
  return needsReview === 'appeal' ? needsReview : OWNER_VISIBLE_REVIEW;
}

type ViewerImageState = {
  needsReview?: string | null;
  blockedFor?: string | null;
  metadata?: unknown;
};

/**
 * An image row as a reader returns it to `asModerator` false: the review hold, block reason and
 * metadata cut to what `ownerVisibleNeedsReview`, `ownerVisibleBlockedFor` and
 * `stripBlockProvenanceMetadata` let a non-moderator see. Only fields the row carries are touched.
 */
export function imageForViewer<T extends ViewerImageState>(image: T, asModerator: boolean): T {
  if (asModerator === true) return image;
  const viewed = { ...image };
  if ('needsReview' in image) viewed.needsReview = ownerVisibleNeedsReview(image.needsReview);
  if ('blockedFor' in image) viewed.blockedFor = ownerVisibleBlockedFor(image.blockedFor);
  if ('metadata' in image)
    viewed.metadata = stripBlockProvenanceMetadata(
      image.metadata as Record<string, unknown> | null | undefined
    );
  return viewed;
}

type BlockState = { ingestion?: ImageIngestionStatus | string | null; blockedFor?: string | null };

/**
 * Blocked when ingestion is Blocked or a block reason is present. The owner's live signal carries
 * no reason for most blocks, so ingestion alone must suffice.
 */
export function isImageShownBlocked(image: BlockState) {
  return image.ingestion === ImageIngestionStatus.Blocked || !!image.blockedFor;
}

/**
 * The post editor's TOS notice. An owner-actionable hold is not one: the owner clears it in the
 * editor. The reason is named to moderators only.
 */
export function editorBlockNotice(image: BlockState, isModerator: boolean) {
  const isBlocked =
    image.ingestion === ImageIngestionStatus.Blocked && !isOwnerExemptBlock(image.blockedFor);
  return { isBlocked, reason: isBlocked && isModerator ? image.blockedFor ?? null : null };
}
