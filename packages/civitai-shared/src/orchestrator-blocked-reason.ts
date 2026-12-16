// Moderator-facing names for the orchestrator's output `blockedReason` codes, and the generator's own
// derived ones (`nsfwCapped`, `privateGen`, `siteRestricted`, `canUpgrade`, `pendingRating`). The
// generator's user-facing sentences for the same codes are `BLOCKED_REASONS` in the main app's
// `src/shared/orchestrator/workflow-data.ts`; these are short labels for a reviewer, not messages to an
// owner. A code missing here is shown as written.

export const ORCHESTRATOR_BLOCKED_REASON_LABELS: Readonly<Record<string, string>> = {
  MatureContent: 'Mature content',
  NsfwLevel: "Over a resource's rating limit",
  NSFWLevel: "Over a resource's rating limit",
  NSFWLevelSourceImageRestricted: 'Unconfirmed source image (capped at PG-13)',
  nsfwCapped: "Over the request's rating cap",
  privateGen: 'Mature output of a private generation',
  siteRestricted: 'Mature, not shown on this site',
  canUpgrade: 'Mature, unlockable with yellow Buzz',
  membershipRequired: 'Needs a membership',
  pendingRating: 'Awaiting a rating',
  tos: 'Terms of service',
  ChildReference: 'Child reference',
  Bestiality: 'Bestiality',
  'Child Sexual - Anime': 'Sexual content involving a minor (anime)',
  'Child Sexual - Realistic': 'Sexual content involving a minor (realistic)',
};

/** The label for `code`, or the code itself when it is not one of the known ones. */
export function orchestratorBlockedReasonLabel(code: string): string {
  return Object.hasOwn(ORCHESTRATOR_BLOCKED_REASON_LABELS, code)
    ? ORCHESTRATOR_BLOCKED_REASON_LABELS[code]
    : code;
}

/**
 * Codes that block an output for content no one may view, whatever its rating: Mods Studio never asks
 * the orchestrator for such an output's original, and those go through the child-safety review path
 * instead.
 */
const PROHIBITED_BLOCKED_REASONS: ReadonlySet<string> = new Set([
  'ChildReference',
  'Bestiality',
  'Child Sexual - Anime',
  'Child Sexual - Realistic',
]);

export const isProhibitedBlockedReason = (code: string | null | undefined): boolean =>
  !!code && PROHIBITED_BLOCKED_REASONS.has(code);
