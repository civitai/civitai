import { describe, expect, it } from 'vitest';
import {
  imageGuardBlurLevels,
  sessionBlurNsfw,
  signedInViewerBlurLevels,
  viewerUserBrowsingLevel,
} from '~/components/BrowsingLevel/blur-levels';
import { isBlurredLevel } from '~/components/ImageGuard/image-guard-level';

/**
 * The blur rules `BrowsingLevelProvider` and `CivitaiSessionProvider` apply, outside React, so the
 * model page's shell can tell whether the first carousel slide renders unblurred. Literal bit
 * values: PG 1, PG13 2, R 4, X 8, XXX 16, Blocked 32; the mature set (R|X|XXX|Blocked) is 60.
 */

const USER = { showNsfw: true, blurNsfw: false, browsingLevel: 1 | 2 | 4 };
const viewer = (
  overrides: Partial<Parameters<typeof signedInViewerBlurLevels>[0]> = {}
): Parameters<typeof signedInViewerBlurLevels>[0] => ({
  user: USER,
  settings: {},
  allowMatureContent: true,
  isRestricted: false,
  ...overrides,
});

describe('viewerUserBrowsingLevel', () => {
  it('the saved level while NSFW is on, PG only while it is off', () => {
    expect(viewerUserBrowsingLevel({ showNsfw: true, browsingLevel: 31 })).toBe(31);
    expect(viewerUserBrowsingLevel({ showNsfw: false, browsingLevel: 31 })).toBe(1);
  });
});

describe('imageGuardBlurLevels', () => {
  it('blur on: every mature level, whatever the viewer browses', () => {
    expect(imageGuardBlurLevels({ blurNsfw: true, userBrowsingLevel: 31 })).toBe(60);
    expect(imageGuardBlurLevels({ blurNsfw: true, userBrowsingLevel: 1 })).toBe(60);
  });

  it('blur off: the mature levels the viewer does not browse', () => {
    expect(imageGuardBlurLevels({ blurNsfw: false, userBrowsingLevel: 1 | 2 | 4 })).toBe(56);
    expect(imageGuardBlurLevels({ blurNsfw: false, userBrowsingLevel: 31 })).toBe(32);
    expect(imageGuardBlurLevels({ blurNsfw: false, userBrowsingLevel: 1 })).toBe(60);
  });
});

describe('sessionBlurNsfw', () => {
  it('the settings value when read, else the session value', () => {
    const user = { blurNsfw: true };
    expect(sessionBlurNsfw({ user, settingsBlurNsfw: false, allowMatureContent: true })).toBe(
      false
    );
    expect(sessionBlurNsfw({ user, settingsBlurNsfw: undefined, allowMatureContent: true })).toBe(
      true
    );
  });

  it('a domain without mature content always blurs', () => {
    expect(
      sessionBlurNsfw({
        user: { blurNsfw: false },
        settingsBlurNsfw: false,
        allowMatureContent: false,
      })
    ).toBe(true);
  });
});

describe('signedInViewerBlurLevels', () => {
  it('blur off, browsing PG–R: X and above blurred (56)', () => {
    expect(signedInViewerBlurLevels(viewer())).toBe(56);
  });

  it('the settings read wins over the session for blur and NSFW', () => {
    expect(signedInViewerBlurLevels(viewer({ settings: { blurNsfw: true } }))).toBe(60);
    expect(signedInViewerBlurLevels(viewer({ settings: { showNsfw: false } }))).toBe(60);
  });

  it('a restricted region browses SFW only, so every mature level is blurred', () => {
    expect(signedInViewerBlurLevels(viewer({ isRestricted: true }))).toBe(60);
  });

  it('green blurs every mature level', () => {
    expect(signedInViewerBlurLevels(viewer({ allowMatureContent: false }))).toBe(60);
  });

  // A level outside vs inside the viewer's blur set, at two points of the mature range.
  it.each([
    ['R, browsed', 4, false],
    ['X, not browsed', 8, true],
    ['XXX, not browsed', 16, true],
  ])('%s: blurred %s for a PG–R viewer with blur off', (_, level, blurred) => {
    expect(isBlurredLevel(level, signedInViewerBlurLevels(viewer()))).toBe(blurred);
  });

  it.each([
    ['X, browsed', 8, false],
    ['XXX, browsed', 16, false],
    ['Blocked, never browsed', 32, true],
  ])('%s: blurred %s for a PG–XXX viewer with blur off', (_, level, blurred) => {
    const levels = signedInViewerBlurLevels(viewer({ user: { ...USER, browsingLevel: 31 } }));
    expect(isBlurredLevel(level, levels)).toBe(blurred);
  });
});
