import type {
  PrefetchHiddenPreferencesArgs,
  SsrHiddenPreferencesHelpers,
} from '~/server/trpc/feed-go-ssr-prefetch';
import { prefetchHiddenPreferencesForSsr } from '~/server/trpc/feed-go-ssr-prefetch';

type UsernameQuery = { prefetch: (input: { username: string }) => Promise<unknown> };

/** The page helpers the profile layout's prefetch uses. */
export type ProfileLayoutSsrHelpers = SsrHiddenPreferencesHelpers & {
  userProfile: { get: UsernameQuery; overview: UsernameQuery };
};

/**
 * What a `/user/[username]` tab's server render prefetches for the profile layout
 * (`UserProfileLayout`): the profile, its overview and the viewer's hidden preferences.
 *
 * The layout's header renders the cover only after `useApplyHiddenPreferences` has filtered it,
 * and that hook answers no items while the preferences load. Without them the server render has
 * no cover, and the browser finds the cover image (often the page's largest paint) only after
 * hydration. No `ssg` (a client-side navigation): nothing.
 */
export function prefetchProfileLayoutForSsr(
  {
    ssg,
    username,
    req,
    session,
    features,
  }: Omit<PrefetchHiddenPreferencesArgs, 'ssg'> & {
    ssg: ProfileLayoutSsrHelpers | undefined | null;
    username: string;
  },
  // Passed in by tests, which read what the page's viewer handed it.
  prefetchHiddenPreferences: (
    args: PrefetchHiddenPreferencesArgs
  ) => Promise<void> = prefetchHiddenPreferencesForSsr
) {
  return Promise.all([
    ssg?.userProfile.get.prefetch({ username }),
    ssg?.userProfile.overview.prefetch({ username }),
    prefetchHiddenPreferences({ ssg, req, session, features }),
  ]);
}
