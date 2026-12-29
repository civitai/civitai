import { ImageSort, ModelSort, ModelSortHidden } from '~/server/common/enums';
import type { FilterSubTypes } from '~/providers/FiltersProvider';

export type SortAvailability = {
  isModerator: boolean;
  canViewNsfw: boolean;
  showNsfw: boolean;
  /** Callers that answer for the level themselves, so the rule below does not apply. */
  ignoreNsfwLevel?: boolean;
  /** The `imageHotSort` flag. Off or unset, no image feed offers Hot. */
  hotSort?: boolean;
  /** A feed Hot has no order for: a hub, the followed and new-creator feeds, picked images, a post. */
  withoutHot?: boolean;
  /** The feed on screen asked for Hot and was answered in another sort. */
  refusedHot?: boolean;
};

/** Whether the feed these filters describe is one Hot has no order for. */
export const isFeedWithoutHot = (filters: {
  hubId?: unknown;
  followed?: unknown;
  newCreators?: unknown;
  postId?: unknown;
  postIds?: unknown[];
  ids?: unknown[];
  imageId?: unknown;
}) =>
  !!(
    filters.hubId ||
    filters.followed ||
    filters.newCreators ||
    filters.postId ||
    filters.postIds?.length ||
    filters.ids?.length ||
    filters.imageId
  );

export function isSortAvailable(
  { type, value }: { type: FilterSubTypes; value: string },
  {
    isModerator,
    canViewNsfw,
    showNsfw,
    ignoreNsfwLevel,
    hotSort,
    withoutHot,
    refusedHot,
  }: SortAvailability
) {
  // Before the moderator pass below: the flag and the feed decide this for everyone.
  if (value === ImageSort.Hot && resolvedSortTypes.includes(type))
    return !!hotSort && !withoutHot && !refusedHot && hotSortTypes.includes(type);
  // The feed ranks plays for songs alone.
  if (value === ImageSort.MostPlayed && resolvedSortTypes.includes(type)) return type === 'music';
  if (ignoreNsfwLevel || isModerator) return true;
  if (!canViewNsfw && (value === 'Newest' || value === 'Oldest')) return false;
  if (newestNeedsNsfwTypes.includes(type) && !showNsfw && value === 'Newest') return false;
  return true;
}

// The feeds whose sort is resolved on read. The rule below withholds Newest and
// Oldest from every feed type, but it exists because a freshly posted IMAGE may
// not be rated yet — so a feed of anything else keeps whatever it holds.
const resolvedSortTypes: FilterSubTypes[] = [
  'images',
  'videos',
  'music',
  'modelImages',
  'audioModelImages',
];
// The feeds that withhold Newest from a viewer with mature content off.
const newestNeedsNsfwTypes: FilterSubTypes[] = ['images', 'videos'];
// Audio has its own Rising. The model gallery is served by the Go feed service, which has no Hot.
const hotSortTypes: FilterSubTypes[] = ['images', 'videos'];

/**
 * The sort a viewer is actually served. Filtering the menu options hides a
 * withheld sort from the picker but leaves it selected AND running the query, so
 * every read of an image feed's sort goes through here.
 *
 * Most Reactions rather than the next sort in the menu: it is the one images sort
 * nothing withholds, and reaching for Oldest would put the viewer back in front of
 * what the rule exists to keep away.
 *
 * Resolved on read and never written back, so regaining NSFW browsing returns the
 * feed to the sort its viewer chose.
 */
export function resolveFeedSort<T extends string>(
  { type, value }: { type: FilterSubTypes; value: T },
  availability: SortAvailability
): T | ImageSort.MostReactions {
  if (!resolvedSortTypes.includes(type)) return value;
  return isSortAvailable({ type, value }, availability) ? value : ImageSort.MostReactions;
}

/**
 * Why `resolveFeedSort` served Most Reactions in place of `value`, for the sort
 * menu to say so; null when it served `value` itself. Without it the swap reads
 * as the viewer's own choice being overridden.
 */
export function withheldSortReason(
  { type, value }: { type: FilterSubTypes; value: string },
  availability: SortAvailability
) {
  if (resolveFeedSort({ type, value }, availability) === value) return null;
  if (value === ImageSort.Hot)
    return availability.hotSort
      ? `${value} isn't available on this feed yet.`
      : `${value} isn't available here.`;
  if (value === ImageSort.MostPlayed) return `${value} is only for songs.`;
  if (availability.canViewNsfw) return `${value} needs mature content turned on.`;
  // Not "on this site": a restricted region also lacks canViewNsfw on every domain.
  return `${value} isn't available here.`;
}

/** The model sorts a viewer can pick: the feed's sort menu and the model search's. */
export const modelSortOptions = Object.values(ModelSort).filter(
  (x) => !Object.values(ModelSortHidden).includes(x)
);
