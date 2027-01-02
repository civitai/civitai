import { Prisma } from '@prisma/client';
import {
  GRACE_PRIOR_BLOCKED_FOR_KEY,
  GRACE_PRIOR_INGESTION_KEY,
  GRACE_PRIOR_KEYS,
  GRACE_PRIOR_NEEDS_REVIEW_KEY,
  GRACE_PRIOR_NSFW_LEVEL_KEY,
  GRACE_PRIOR_NSFW_LOCKED_KEY,
} from '@civitai/shared/account-deletion-grace';
export type ImageRemovalMode = 'grace' | 'immediate';

/** Absent means immediate: backlog accounts predate the choice and must keep hard-delete. */
export function imageRemovalMode(removeImages?: boolean): ImageRemovalMode {
  return removeImages === false ? 'grace' : 'immediate';
}

/** `imageRemovalMode` read back from a deleted account's row (`u`): true for 'immediate'. */
export const immediateRemovalSql = (u: Prisma.Sql) =>
  Prisma.sql`(${u}.meta->>'imageRemoval' IS NULL OR ${u}.meta->>'imageRemoval' = 'immediate')`;

/**
 * `Image.metadata` keys the grace block writes: the image's state before it. `blockedFor =
 * 'moderated'` is what a moderator block writes too, so only these tell the two apart.
 */
export const PRIOR_INGESTION_KEY = GRACE_PRIOR_INGESTION_KEY;
export const PRIOR_BLOCKED_FOR_KEY = GRACE_PRIOR_BLOCKED_FOR_KEY;
/**
 * The image's `needsReview` before the grace block, which clears every review but 'csam' on the
 * rows it hides.
 */
export const PRIOR_NEEDS_REVIEW_KEY = GRACE_PRIOR_NEEDS_REVIEW_KEY;
export const PRIOR_NSFW_LEVEL_KEY = GRACE_PRIOR_NSFW_LEVEL_KEY;
export const PRIOR_NSFW_LOCKED_KEY = GRACE_PRIOR_NSFW_LOCKED_KEY;
export const PRIOR_KEYS = GRACE_PRIOR_KEYS;
/** ` - key::text` for every grace breadcrumb: after a jsonb value, strips them all. */
export const minusPriorKeysSql = Prisma.join(
  PRIOR_KEYS.map((key) => Prisma.sql`${key}::text`),
  ' - ',
  ' - '
);
