import { describe, expect, test } from 'vitest';
import { coverMotionAllowed, showsCoverVideo } from '~/components/Apps/listingCoverMotion';

/**
 * The decisions behind a listing's video cover, every input pinned in BOTH directions. The
 * rendered behaviour (hover/focus play, no <video> at all without motion) is pinned against the
 * real components in `ListingCoverMedia.browser.test.tsx`.
 */

describe('coverMotionAllowed — autoplay setting AND prefers-reduced-motion', () => {
  test.each([
    ['autoplay on, no reduced motion', { autoplayGifs: true, reducedMotion: false }, true],
    [
      'autoplay unset (site default), no reduced motion',
      { autoplayGifs: undefined, reducedMotion: false },
      true,
    ],
    ['autoplay OFF', { autoplayGifs: false, reducedMotion: false }, false],
    ['prefers reduced motion', { autoplayGifs: true, reducedMotion: true }, false],
    ['both off', { autoplayGifs: false, reducedMotion: true }, false],
  ])('%s', (_name, viewer, expected) => {
    expect(coverMotionAllowed(viewer)).toBe(expected);
  });
});

describe('showsCoverVideo — the video only when there is one, it has a poster, and motion is allowed', () => {
  const base = {
    coverUrl: 'still-a1',
    coverVideoUrl: 'video-b2',
    broken: false,
    motion: true,
    armed: true,
  };
  test.each([
    ['all present, motion allowed', base, true],
    ['motion not allowed', { ...base, motion: false }, false],
    ['an IMAGE cover (no playable rendition)', { ...base, coverVideoUrl: null }, false],
    [
      'an image cover from a producer that omits the field',
      { ...base, coverVideoUrl: undefined },
      false,
    ],
    ['no still to poster it', { ...base, coverUrl: null }, false],
    ['the still failed to load', { ...base, broken: true }, false],
    // A store card before its first hover/focus: the still, and no <video> to download.
    ['not yet armed (a card never engaged)', { ...base, armed: false }, false],
  ])('%s', (_name, input, expected) => {
    expect(showsCoverVideo(input)).toBe(expected);
  });
});
