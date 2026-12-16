import { describe, expect, it } from 'vitest';
import { recordingSsg, trialRequest } from '~/tests/pages/ssr-skip-prefetch.fixture';
import { prefetchProfileLayoutForSsr } from '~/server/utils/profile-layout-ssr';

/**
 * A `/user/[username]` tab's server render prefetches what the profile layout reads, the viewer's
 * hidden preferences included. The layout's header renders the cover only once those preferences
 * have filtered it, so without them the server render has no cover and the browser finds the cover
 * image only after hydration.
 */

describe('prefetchProfileLayoutForSsr', () => {
  it("prefetches the profile, its overview and the viewer's hidden preferences", async () => {
    const calls: string[] = [];

    await prefetchProfileLayoutForSsr({
      ssg: recordingSsg(calls) as never,
      username: 'Lantern',
      req: trialRequest({ url: '/user/Lantern/models' }).req as never,
      session: null,
      features: {},
    });

    expect(calls.sort()).toEqual([
      'prefetch hiddenPreferences.getHidden',
      'prefetch userProfile.get',
      'prefetch userProfile.overview',
    ]);
  });
});
