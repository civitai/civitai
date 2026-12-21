// Shared by the event definition (server) and the event page (client), so it must stay free of
// server imports.
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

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
/** Milestone cosmetics stay claimable until this (UTC), a week after the event ends. */
export const TREE_FARM_CLAIM_END = new Date('2027-01-08T00:00:00.000Z');

/** Ornaments a tree holds before it fills and ships. */
export const TREE_CAPACITY = 20;
/** The line job alerts when fewer ready trees of the current band than this are left. */
export const BUFFER_LOW_AT = 5;

/** What planting a private tree costs, in Buzz of any colour. A player's first one is free. */
export const PRIVATE_TREE_PRICE = 100;
/** Blue first, as the shop's 'blue-first'. */
export const PRIVATE_TREE_ACCOUNT_TYPES: BuzzSpendType[] = ['blue', 'green', 'yellow'];
/** The most shipped trees one getShippedNumbers read labels: the list stops numbering past this. */
export const TREE_FARM_SHIPPED_NUMBERS_MAX = 200;
/** The most images one getTreeCards read looks up: the official account's images on a feed page. */
export const TREE_FARM_TREE_CARDS_MAX = 100;
/** The garland a shipped tree's feed card wears: a `ContentDecoration` cosmetic's shape, as REMIX_FRAME. */
export const TREE_CARD_FRAME = {
  cssFrame:
    'repeating-linear-gradient(45deg, #c92a2a 0 10px, #f1f3f5 10px 20px, #2f9e44 20px 30px)',
} as const;
/**
 * Trees on the line at once. Tunable without a deploy through the KeyValue row
 * `TREE_LINE_SLOTS_KEY` (a whole number, 1..TREE_LINE_SLOTS_MAX); this is the fallback.
 */
export const TREE_LINE_SLOTS = 3;
export const TREE_LINE_SLOTS_KEY = 'tree-farm:line-slots';
/** The slot CHECK's ceiling (migration 20280109130000_event_tree_slot_ceiling): slots 0..11. */
export const TREE_LINE_SLOTS_MAX = 12;
/**
 * An ornament's size as a fraction of the tree image's width: where a new hang starts, and the most
 * it may be resized to. Tunable without a deploy through the KeyValue row
 * `TREE_ORNAMENT_SCALE_KEY` (`{ "default": number, "max": number }`); these are the fallbacks.
 */
export const TREE_ORNAMENT_SCALE_KEY = 'tree-farm:ornament-scale';
export type TreeOrnamentScale = { default: number; max: number };
export const TREE_ORNAMENT_SCALE: TreeOrnamentScale = { default: 0.09, max: 0.15 };
/** How long a full tree waits before it ships, in seconds; the KeyValue row overrides it. */
export const TREE_LOAD_IN_SECONDS = 30;
export const TREE_LOAD_IN_SECONDS_KEY = 'tree-farm:load-in-seconds';
export const TREE_LOAD_IN_SECONDS_MAX = 3600;

/**
 * Whether accounts newer than the event start (below the score tier) may play. false adds
 * eventAccountOldEnoughSql to the hanger rule. Read through treeFarmHangerSql (tree-farm/player.ts).
 */
export const TREE_FARM_2026_NEW_ACCOUNTS_ALLOWED = true;

/** Ornaments with a note one player may hang per hour. Notes themselves are the `treeFarm2026Notes` flag. */
export const ORNAMENT_NOTES_PER_HOUR = 10;

/** Why a milestone's Claim is or is not offered to this viewer. */
export type TreeFarmMilestoneReason =
  | 'locked'
  | 'claimed'
  | 'closed'
  | 'not-eligible'
  | 'claimable';

/** `User.settings[AUTO_HANG_SETTING][event] = true`: Civchan hangs this player's ornaments. */
export const AUTO_HANG_SETTING = 'treeFarmAutoHang';
/** On every UserCosmetic row of an ornament Civchan must leave alone. Only `false` is ever stored. */
export const AUTO_HANG_OPT_OUT_KEY = 'autoHang';
