import { create } from 'zustand';

/**
 * Deferred avatar hydration for the search pages, behind the `searchDeferAvatarHydration` flag.
 *
 * `withUserHydration` (./userHydration) replaces the stale avatar baked into a search document
 * with the current one, and by default it does so BEFORE handing the response to InstantSearch:
 * a second round trip (`user.getSearchHydration`) after the search itself, during which no card,
 * and so no card image, exists. On a search page hard load that hop sits between the search
 * response and the first result image request, which is that page's largest paint.
 *
 * With the flag on, the search pages' client returns the search response at once and fetches the
 * avatars alongside; they land in this store and `useInfiniteHitsTransformed` swaps them onto the
 * hits that carry a different one. The cards then render (and their images start loading) one
 * round trip earlier, showing the document's stored avatar until the current one arrives.
 *
 * A leaf, so `FeatureFlagsProvider` can write the flag without pulling a search client into every
 * page (the same reason as `site-search-transport`).
 */

let deferred = false;

/** Written by `FeatureFlagsProvider` from the `searchDeferAvatarHydration` flag. Browser only. */
export function setSearchAvatarHydrationDeferred(enabled: boolean) {
  deferred = enabled;
}

export const isSearchAvatarHydrationDeferred = () => deferred;

type ProfilePictures = Record<number, unknown>;

/** The current avatar of every user a deferred hydration has answered for, by user id. */
export const useSearchProfilePictures = create<{
  pictures: ProfilePictures;
  merge: (pictures: ProfilePictures) => void;
}>((set) => ({
  pictures: {},
  merge: (pictures) => {
    if (!Object.keys(pictures).length) return;
    set((state) => ({ pictures: { ...state.pictures, ...pictures } }));
  },
}));

type HitWithUser = { user?: { id?: number; profilePicture?: unknown } | null };

/**
 * The hits with each known user's current avatar in place of the stored one. Returns the SAME
 * array when nothing differs (always, with the flag off: the store stays empty), and the same
 * object for every hit it does not change, so memoized cards only re-render when their avatar
 * actually moved.
 */
export function applySearchProfilePictures<T>(hits: T[], pictures: ProfilePictures): T[] {
  let changed = false;
  const next = hits.map((hit) => {
    const user = (hit as HitWithUser)?.user;
    const id = user?.id;
    if (!user || typeof id !== 'number' || !(id in pictures)) return hit;
    // `in` above, not truthiness: a removed avatar is `null`, and that null is the answer.
    if (user.profilePicture === pictures[id]) return hit;
    changed = true;
    return { ...hit, user: { ...user, profilePicture: pictures[id] } };
  });
  return changed ? next : hits;
}
