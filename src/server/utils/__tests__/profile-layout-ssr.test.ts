import { describe, expect, it } from 'vitest';
import type { PrefetchHiddenPreferencesArgs } from '~/server/trpc/feed-go-ssr-prefetch';
import { recordingSsg, trialRequest } from '~/tests/pages/ssr-skip-prefetch.fixture';
import { prefetchProfileLayoutForSsr } from '~/server/utils/profile-layout-ssr';

/**
 * A `/user/[username]` tab's server render prefetches what the profile layout reads, the viewer's
 * hidden preferences included. The layout's header renders the cover only once those preferences
 * have filtered it, so without them the server render has no cover and the browser finds the cover
 * image only after hydration.
 */

// A signed-in viewer and flags distinct from any default, so a call that drops or hardcodes either
// cannot pass for this one.
const SESSION = {
  user: { id: 5, username: 'lantern-viewer', isModerator: false },
} as PrefetchHiddenPreferencesArgs['session'];
const FEATURES = { hiddenPrefsCompact: true };
const request = () => trialRequest({ url: '/user/Lantern/models' }).req as never;

describe('prefetchProfileLayoutForSsr', () => {
  it("prefetches the profile, its overview and the viewer's hidden preferences", async () => {
    const calls: string[] = [];

    await prefetchProfileLayoutForSsr({
      ssg: recordingSsg(calls) as never,
      username: 'Lantern',
      req: request(),
      session: SESSION,
      features: FEATURES,
    });

    expect(calls.sort()).toEqual([
      'prefetch hiddenPreferences.getHidden',
      'prefetch userProfile.get',
      'prefetch userProfile.overview',
    ]);
  });

  it("asks for the hidden preferences as the page's own viewer, request and flags", async () => {
    const ssg = recordingSsg([]) as never;
    const req = request();
    const received: PrefetchHiddenPreferencesArgs[] = [];

    await prefetchProfileLayoutForSsr(
      { ssg, username: 'Lantern', req, session: SESSION, features: FEATURES },
      async (args) => {
        received.push(args);
      }
    );

    expect(received).toHaveLength(1);
    expect(received[0].ssg).toBe(ssg);
    expect(received[0].req).toBe(req);
    expect(received[0].session).toBe(SESSION);
    expect(received[0].features).toBe(FEATURES);
  });
});
