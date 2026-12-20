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
 * The header filters the cover through the hidden preferences, so without them the server renders
 * no cover and the browser finds that image (often the largest paint) only after hydration.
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

/** A phone's user agent (see `profileLayoutSeedProps`). */
const PHONE_USER_AGENT = /Mobi/i;

/**
 * The page props that seed the profile layout's phone-or-wider decision (`useProfileRedesignLayout`)
 * from the request's user agent, under `profileUaLayoutSeed`. The server cannot measure the
 * viewport, so without a seed it renders the wider layout and a phone switches to its own layout
 * after mount, moving the page. Flag off: no props, exactly as before.
 *
 * Phones only: a UA naming "Mobi" (iPhone and Android phones; Android tablets omit it). Not the
 * shared `isMobileUserAgent`, which also matches Android tablets, whose window is usually wider
 * than the phone breakpoint: seeding them the phone layout would add a switch after mount.
 */
export function profileLayoutSeedProps({
  req,
  features,
}: {
  req: { headers: Record<string, string | string[] | undefined> };
  features: { profileUaLayoutSeed?: boolean } | null | undefined;
}): { initialMobile?: boolean } {
  if (!features?.profileUaLayoutSeed) return {};
  const userAgent = req.headers['user-agent'];
  return { initialMobile: typeof userAgent === 'string' && PHONE_USER_AGENT.test(userAgent) };
}
