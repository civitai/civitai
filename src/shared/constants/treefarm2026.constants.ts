// Shared by the event definition (server) and the event page (client), so it must stay free of
// server imports.

export const TREE_FARM_2026_EVENT = 'treefarm2026';

/**
 * Milestone cosmetics carry `data[TREE_FARM_2026_MILESTONE_KEY] = TREE_FARM_2026_EVENT`, never
 * `data.event`: any string `data.event` makes a cosmetic an event decoration (a hat), which profiles
 * hide and frames skip.
 */
export const TREE_FARM_2026_MILESTONE_KEY = 'treeFarmMilestone';

// UTC. ENDS_AT is exclusive. Play before STARTS_AT needs the `treeFarm2026` flag (PREVIEW_FROM).
// 9 AM North Pole time (America/Boise, MST) on Wednesday, December 9.
export const TREE_FARM_2026_STARTS_AT = new Date('2026-12-09T16:00:00.000Z');
export const TREE_FARM_2026_ENDS_AT = new Date('2027-01-01T00:00:00.000Z');
export const TREE_FARM_2026_PREVIEW_FROM = new Date('2026-11-30T00:00:00.000Z');

/** Ornaments a tree holds before it fills and ships. */
export const TREE_CAPACITY = 20;
/** Trees on the line at once. Matches the migration's slot CHECK (0..2). */
export const TREE_LINE_SLOTS = 3;
/** How long a full tree waits before it ships. */
export const TREE_LOAD_IN_MS = 60_000;

/**
 * Whether accounts newer than the event start (below the score tier) may play. false gates on
 * eventPlayerEligibleSql, true on eventInGoodStandingSql alone. Read through treeFarmPlayerSql (tree-farm/player.ts).
 */
export const TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED = true;

/** Ornaments with a note one player may hang per hour. Notes themselves are the `treeFarm2026Notes` flag. */
export const ORNAMENT_NOTES_PER_HOUR = 10;

/**
 * Why a rung's Claim is or is not available to this user: not reached yet, already theirs, claims
 * closed, reached but they have not hung an ornament since the start (or are not in good standing),
 * or claimable now.
 */
export type TreeFarmMilestoneReason =
  | 'locked'
  | 'claimed'
  | 'closed'
  | 'not-eligible'
  | 'claimable';
