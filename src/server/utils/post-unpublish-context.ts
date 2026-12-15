import { POST_PENDING_DELETE_REASON } from '@civitai/db-queries/content-deletion';
import {
  postTakedownKindOf,
  TAKEDOWN_CLEARED_KEY,
  type PostTakedownKind,
} from '@civitai/db-queries/post-takedown';

export type PostUnpublishContext = {
  // True when the post carries a `prevPublishedAt` stash — i.e. it was
  // previously public, then unpublished via the parent model/version flow.
  // Drives the restore-only UI in PostEditSidebar: when set, the post
  // cannot be rescheduled, only republished at its original date.
  wasPublished: boolean;
  /**
   * Unpublished by a delete that is kept for now. Its owner is told only that the post isn't
   * available: never why, since a member is never told a delete was kept.
   */
  unavailable: boolean;
  unpublishedAt: Date | null;
  /** Moderators only: after a takedown this is the moderator. */
  unpublishedBy: number | null;
  /** The finished line a taken-down post's owner reads; the same for every broken rule. */
  takedownNotice: string | null;
  // Surfaced via JOIN so the UI can build a link back to the parent model
  // edit page (where the actual unpublish reason + custom message live).
  // We deliberately don't surface the reason directly on the post —
  // model-level reasons like "insufficient-description" don't always map
  // onto the post itself, so showing them in the post alert is misleading.
  parentModelId: number | null;
};

export const PUBLISHED_POST_CONTEXT: PostUnpublishContext = {
  wasPublished: false,
  unavailable: false,
  unpublishedAt: null,
  unpublishedBy: null,
  takedownNotice: null,
  parentModelId: null,
};

const TAKEDOWN_NOTICE: Record<PostTakedownKind, string> = {
  rules: "A moderator unpublished this post because it doesn't follow our Terms of Service.",
  other: 'A moderator unpublished this post.',
};

/**
 * What a post's unpublish stamp (`Post.metadata`) tells its owner. A kept delete's stamp reads as
 * unavailable while that delete is queued (`deleteQueued`); once released, as a plain unpublished
 * post its owner can publish again, never as a parent's unpublish.
 */
export function postUnpublishContextOf(
  metadata: Record<string, unknown>,
  parentModelId: number | null,
  deleteQueued: boolean,
  viewerIsModerator = false
): PostUnpublishContext {
  if (metadata.unpublishedReason === POST_PENDING_DELETE_REASON)
    return { ...PUBLISHED_POST_CONTEXT, unavailable: deleteQueued };
  const rawUnpublishedAt = metadata.unpublishedAt;
  const rawUnpublishedBy = metadata.unpublishedBy;
  const takedown = postTakedownKindOf(metadata);
  return {
    // A takedown, or one since cleared, keeps `prevPublishedAt` for the date a publish restores; it
    // is not a parent's unpublish.
    wasPublished: !!metadata.prevPublishedAt && !takedown && !metadata[TAKEDOWN_CLEARED_KEY],
    unavailable: false,
    unpublishedAt: typeof rawUnpublishedAt === 'string' ? new Date(rawUnpublishedAt) : null,
    unpublishedBy:
      viewerIsModerator && typeof rawUnpublishedBy === 'number' ? rawUnpublishedBy : null,
    takedownNotice: takedown ? TAKEDOWN_NOTICE[takedown] : null,
    parentModelId,
  };
}
