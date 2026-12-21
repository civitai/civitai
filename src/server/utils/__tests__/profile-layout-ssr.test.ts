import { describe, expect, it } from 'vitest';
import type { PrefetchHiddenPreferencesArgs } from '~/server/trpc/feed-go-ssr-prefetch';
import { recordingSsg, trialRequest } from '~/tests/pages/ssr-skip-prefetch.fixture';
import {
  prefetchProfileLayoutForSsr,
  profileLayoutSeedProps,
} from '~/server/utils/profile-layout-ssr';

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

describe('profileLayoutSeedProps', () => {
  const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const ANDROID =
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const DESKTOP =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  const req = (userAgent?: string) => ({
    headers: userAgent === undefined ? {} : { 'user-agent': userAgent },
  });
  const ON = { profileUaLayoutSeed: true };

  it('flag off or missing: no props, whatever the device', () => {
    expect(profileLayoutSeedProps({ req: req(IPHONE), features: {} })).toEqual({});
    expect(
      profileLayoutSeedProps({ req: req(IPHONE), features: { profileUaLayoutSeed: false } })
    ).toEqual({});
    expect(profileLayoutSeedProps({ req: req(IPHONE), features: null })).toEqual({});
  });

  it("flag on: the request's user agent decides phone or wider", () => {
    expect(profileLayoutSeedProps({ req: req(IPHONE), features: ON })).toEqual({
      initialMobile: true,
    });
    expect(profileLayoutSeedProps({ req: req(ANDROID), features: ON })).toEqual({
      initialMobile: true,
    });
    expect(profileLayoutSeedProps({ req: req(DESKTOP), features: ON })).toEqual({
      initialMobile: false,
    });
    expect(profileLayoutSeedProps({ req: req(), features: ON })).toEqual({ initialMobile: false });
  });

  // An Android tablet's UA names Android but not "Mobile", and its window is usually wider than the
  // phone breakpoint: seeding it the phone layout would add a switch after mount that flag-off lacks.
  it('flag on: an Android tablet is not seeded the phone layout', () => {
    const ANDROID_TABLET =
      'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    expect(profileLayoutSeedProps({ req: req(ANDROID_TABLET), features: ON })).toEqual({
      initialMobile: false,
    });
  });
});
