import { getArticleUnpublishReason } from '~/server/common/moderation-helpers';
import type { ArticleMetadata } from '~/server/schema/article.schema';

/**
 * An article's metadata as one viewer may read it. Moderators get all of it. Its author gets what
 * the unpublished banner renders: a reason the banner has words for, and the moderator's note only
 * where the banner shows it (`other`). Anyone else gets none of the unpublish record, which stays on
 * an article after it is published again.
 */
export function articleMetadataForViewer(
  metadata: ArticleMetadata | null,
  viewer: { isOwner: boolean; isModerator?: boolean }
): ArticleMetadata | null {
  if (!metadata || viewer.isModerator) return metadata;
  const {
    unpublishedReason,
    customMessage,
    unpublishedAt,
    unpublishedBy: _unpublishedBy,
    statusBeforeViolation: _statusBeforeViolation,
    ...rest
  } = metadata;
  if (!viewer.isOwner) return rest;

  const shown: ArticleMetadata = { ...rest, ...(unpublishedAt && { unpublishedAt }) };
  if (!unpublishedReason) return shown;
  // A reason the banner has no words for reads as a Terms of Service takedown.
  if (typeof unpublishedReason !== 'string' || !getArticleUnpublishReason(unpublishedReason))
    return { ...shown, unpublishedReason: 'terms-of-service' };
  return {
    ...shown,
    unpublishedReason,
    ...(unpublishedReason === 'other' && customMessage && { customMessage }),
  };
}
