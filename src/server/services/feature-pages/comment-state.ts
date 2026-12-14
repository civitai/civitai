import type { FpVisibilityRow } from '@civitai/db-queries/feature-page-comments';

/**
 * Shown to anyone through the frame, by the site's own rules: live, not hidden or a ToS violation,
 * not held in the csam queue, by an author who is there, in standing and not erased.
 */
export const isFpRowShown = (row: FpVisibilityRow) =>
  !row.deletedAt &&
  !row.hidden &&
  !row.tosViolation &&
  !row.csamHeld &&
  row.authorExists &&
  !row.authorDeletedAt &&
  row.authorInStanding &&
  !row.erased;
