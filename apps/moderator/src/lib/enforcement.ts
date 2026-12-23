import { BAN_REASONS_ALWAYS_REMOVING_MEDIA as MINOR_SAFETY_BANS } from '@civitai/shared/held-url';

/**
 * Closed lists shared by enforcement pages AND the services behind them.
 *
 * In `$lib`, not `$lib/server`: pickers render these, and a component importing a server module drags
 * the database client into the client bundle. The legal direction is server → here; each list had
 * drifted into three copies (two client, one server) before this file existed.
 */

/** Mirrors the main app's `BanReasonCode`, which `/api/mod/ban-user` parses strictly — a code added
 *  there and not here is missing from the dropdown; one added only here 500s the ban. Leaves out the
 *  main app's `systemOnly` codes, which no moderator sets by hand. */
export const BAN_REASONS = [
  'SexualMinor',
  'SexualMinorGenerator',
  'SexualMinorTraining',
  'SexualPOI',
  'Bestiality',
  'Scat',
  'Nudify',
  'Harassment',
  'SpamBot',
  'BotAccount',
  'BanEvasion',
  'LeaderboardCheating',
  'BuzzCheating',
  'RRDViolation',
  'Other',
] as const;

export type BanReasonCode = (typeof BAN_REASONS)[number];

/**
 * Reasons where leaving the content up is never the intent, so every removal toggle is pre-ticked.
 * The moderator can still untick, and each ban form warns what will go before it is confirmed.
 *
 * Shared by the single- and bulk-ban forms. The main app's `UserBanModal` has its own list because it
 * cannot import across the app boundary. A new code that should take content down belongs in both.
 */
export const BAN_REASONS_REMOVING_CONTENT: BanReasonCode[] = ['SpamBot'];

/**
 * Minor-safety bans always remove media, with no opt-out: the forms lock the box and `setBanned` sends
 * `removeMedia` regardless. Mirrors the main app's `banReasonsAlwaysRemovingMedia`, which
 * `toggleBan` enforces whatever this app sends.
 */
export const BAN_REASONS_ALWAYS_REMOVING_MEDIA: readonly BanReasonCode[] = MINOR_SAFETY_BANS;

export const alwaysRemovesMedia = (reasonCode: string | undefined) =>
  BAN_REASONS_ALWAYS_REMOVING_MEDIA.includes(reasonCode as BanReasonCode);

/** Free-text profile fields a moderator can clear, as `[column, label]`. */
export const PROFILE_FIELDS = [
  ['bio', 'Bio'],
  ['message', 'Profile message'],
  ['location', 'Location'],
] as const;

export type ProfileField = (typeof PROFILE_FIELDS)[number][0];
export const PROFILE_FIELD_KEYS = PROFILE_FIELDS.map(([key]) => key) as ProfileField[];
