// Shared by the event definition (server) and the event page (client), so it must stay free of
// server imports.

export const TREE_FARM_2026_EVENT = 'treefarm2026';

// UTC. ENDS_AT is exclusive. The start is a placeholder until launch is set; play before it needs the
// `treeFarm2026` flag (PREVIEW_FROM). Boards and goals count from STARTS_AT, so tester play never counts.
export const TREE_FARM_2026_STARTS_AT = new Date('2026-12-15T00:00:00.000Z');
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
 * eventPlayerEligibleSql, true on eventInGoodStandingSql alone. Read by placement and the starter claim.
 */
export const TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED = true;

/** Ornaments with a note one player may hang per hour. Notes themselves are the `treeFarm2026Notes` flag. */
export const ORNAMENT_NOTES_PER_HOUR = 10;
