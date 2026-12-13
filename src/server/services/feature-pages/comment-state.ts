import type { FpMirrorFactsRow, FpVisibilityRow } from '@civitai/db-queries/feature-page-comments';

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

/** The platform state the hide-all runbook records for a mirror row it removed. */
export type FpCommentState =
  | 'visible'
  | 'mod-hidden'
  | 'mod-removed'
  | 'retracted'
  | 'erased'
  | 'refused';

/** The state a mirror row stands for, as the runbook records it once its removal is sent. */
export function fpRowState(row: FpMirrorFactsRow): FpCommentState {
  if (row.goneCause === 'refused') return 'refused';
  if (row.pushedState === 'erased' || !row.authorExists || row.authorDeletedAt) return 'erased';
  if (row.goneCause === 'author') return 'retracted';
  // Gone with no cause recorded (a cascade) is removed too, so its text leaves the platform.
  if (row.goneCause || !row.commentExists || row.deletedAt || row.csamHeld || row.removeWantedAt)
    return 'mod-removed';
  if (row.hidden || row.tosViolation) return 'mod-hidden';
  return 'visible';
}
