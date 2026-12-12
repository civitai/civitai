import { resolveFeedSort } from '~/components/Filters/sort-availability';
import { ImageSort } from '~/server/common/enums';
import { MediaType } from '~/shared/utils/prisma/enums';
import type { ColorDomain } from '~/shared/constants/domain.constants';

/** What the server knows of the viewer. Never read from the request input. */
export type FeedSortViewer = {
  isModerator: boolean;
  canViewNsfw: boolean;
  showNsfw: boolean;
  /** The session user's id. */
  userId?: number;
};

/** The feed scope inputs `feedSortExempt` reads. */
export type FeedSortScope = { collectionId?: number; userId?: number };

/**
 * A feed the rule does not apply to: a collection, whose menu offers every sort, and the session
 * user's own media, which the owner pickers ask for in Newest order. apps/feed-go mirrors this in
 * browsing.FeedSortExempt; both read the `exempt` cases of sort-availability.parity.json.
 */
export function feedSortExempt(scope: FeedSortScope, sessionUserId: number | undefined) {
  if (scope.collectionId) return true;
  return !!sessionUserId && scope.userId === sessionUserId;
}

/**
 * The sort the feed menu would have given this viewer. `sort` is a plain input, so a saved
 * filter, a shared link or a hand-written request sends Newest or Oldest whatever the menu
 * withholds; served here as the menu serves it.
 *
 * `modelImages` is the model gallery (`getImagesAsPostsInfinite`); anything else is read from
 * `types`, an audio-only feed being the music feed. apps/feed-go mirrors this in
 * browsing.ResolveFeedSort.
 *
 * `byRegion`: the answer turns on the viewer's region alone (`canViewNsfw` folds it in on a host that
 * allows mature content). The edge cache keys on the URL, not the region, so the caller must not
 * edge-cache that answer.
 */
export function withViewerFeedSort<
  T extends FeedSortScope & { sort?: ImageSort; types?: MediaType[] }
>(
  input: T,
  viewer: FeedSortViewer,
  feed: 'infinite' | 'modelImages',
  domain: ColorDomain
): { input: T; byRegion: boolean } {
  // Hot has its own gates (withHotSortGate, and a refusal the feed reports as `servedSort`).
  if (!input.sort || input.sort === ImageSort.Hot || feedSortExempt(input, viewer.userId))
    return { input, byRegion: false };
  const value = input.sort;
  const type =
    feed === 'modelImages'
      ? 'modelImages'
      : input.types?.length && input.types.every((t) => t === MediaType.audio)
      ? 'music'
      : 'images';
  const sort = resolveFeedSort({ type, value }, viewer);
  const byRegion =
    (domain === 'blue' || domain === 'red') &&
    resolveFeedSort({ type, value }, { ...viewer, canViewNsfw: true }) !==
      resolveFeedSort({ type, value }, { ...viewer, canViewNsfw: false });
  return { input: sort === value ? input : { ...input, sort }, byRegion };
}
