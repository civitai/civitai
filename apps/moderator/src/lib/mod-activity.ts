import { SERVED_ACTIVITY as HELD_SERVED_ACTIVITY } from '@civitai/shared/held-media';
import {
  MINOR_RULED_ACTIVITIES,
  MINOR_TAGS_DISABLED_ACTIVITY,
} from '@civitai/shared/minor-review-activity';
import { RETRACTED_SERVED_ACTIVITY } from '@civitai/shared/retracted-media';
import { APPEAL_KEPT_FOR_REVIEW_ACTIVITY } from '@civitai/shared/rule-hold-review';

/** A rating dispute item sent minor-flagged media: a preview, cover or rating-input url. */
export const MINOR_FLAGGED_SENT_ACTIVITY = 'minorFlaggedMedia:sent';

/** A Bulk Ban email-domain search: who looked up which domain, and how many accounts it returned. */
export const EMAIL_DOMAIN_LOOKUP_ACTIVITY = 'emailDomainLookup';

/** Written beside another action's row, by a backfill, or when media is served, never as a
 *  moderator's own action, so a count of actions taken skips them. */
export const COMPANION_ACTIVITIES: string[] = [
  ...MINOR_RULED_ACTIVITIES,
  MINOR_TAGS_DISABLED_ACTIVITY,
  APPEAL_KEPT_FOR_REVIEW_ACTIVITY,
  HELD_SERVED_ACTIVITY,
  RETRACTED_SERVED_ACTIVITY,
  MINOR_FLAGGED_SENT_ACTIVITY,
  // A search, not an action taken.
  EMAIL_DOMAIN_LOOKUP_ACTIVITY,
];

// Filtered out of the default view, not dropped — one toggle brings them back.
//
// 🔴 Filter in SQL, never over a fetched page: `getModActivity` limits four queries and merges them,
// so filtering the result narrows a window that was already truncated by the rows being filtered out.
// An account carrying 100 crowd votes since its last removal then reads as never enforced against, on
// the screen where the next strike is decided.
//
// `setNsfwLevel` is deliberately NOT here: `updateImageNsfwLevel` records it, and that is how the
// ingestion-error, ratings and downleveled queues BLOCK an image. It reads as a rating and is
// sometimes an enforcement action.

export const RATING_ACTIVITIES = [
  // Knights of New Order crowd votes — not a moderator's decision at all, and a busy image carries several.
  'setNsfwLevelKono',
  // A Paladin consensus on a flagged tag, written back by Knights; the player is the actor.
  'moderateTagKono',
  'ratingReview',
  'moderateTag',
  'disableTag',
  'addTag',
  'deleteTag',
];

/** Activities whose second segment is a verb rather than a value, a count or an id — `buzz:send` and
 *  `buzz:deduct` are two decisions and must not share a row. */
export const DIRECTIONAL_ACTIVITIES = new Set(['buzz', 'comments', 'reviews']);

/** The filter key for an activity. A directional family's trailing segments are amounts, counts or
 *  reasons, so `buzz:send:green:Reward:100000` files under `buzz:send`; every other activity stays
 *  whole, because `minor:true` and `minor:false` are opposite decisions. */
export function activityGroup(activity: string) {
  const [name, second] = activity.split(':');
  return second && DIRECTIONAL_ACTIVITIES.has(name) ? `${name}:${second}` : activity;
}

/** True for a key `activityGroup` produces for a directional family (`buzz:send`), which matches its
 *  parameterised members; false for anything else, including a bare `buzz`. */
export function isFamilyGroup(key: string) {
  const [name, second, ...rest] = key.split(':');
  return !!second && !rest.length && DIRECTIONAL_ACTIVITIES.has(name);
}

/** `at` is the row's `createdAt` as Postgres prints it, never a JS `Date`: the column has no time zone,
 *  and a Date round-trip shifts it by the host's offset wherever the reader and the parameter
 *  serialiser disagree — every page then repeats the first. */
export type ModActivityCursor = { at: string; id: number };

/** One filter option: an `activityGroup` key on one entity type, counted over the whole history. */
export type ModActivityCount = { activity: string; entityType: string; count: number };

/** A purge whose answer was lost: sent, and it may or may not have run. Never a confirmed purge. */
export const PURGE_UNCONFIRMED_ACTIVITY = 'purgeAllContentUnconfirmed';

/** Activities whose recorded name would mislead, or read as a bare code, in a list. */
const ACTIVITY_LABELS: Record<string, string> = {
  [PURGE_UNCONFIRMED_ACTIVITY]: 'Purge sent, not confirmed',
  [RETRACTED_SERVED_ACTIVITY]: 'Viewed retracted media',
  [HELD_SERVED_ACTIVITY]: 'Viewed held media',
  [MINOR_FLAGGED_SENT_ACTIVITY]: 'Sent minor-flagged media',
};

/** Camel-cased enum values read as identifiers in a list a moderator scans. */
export const activityLabel = (activity: string) =>
  ACTIVITY_LABELS[activity] ??
  activity.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());

/** The recorded name, except where that name alone would mislead. */
export const activityBadge = (activity: string) => ACTIVITY_LABELS[activity] ?? activity;
