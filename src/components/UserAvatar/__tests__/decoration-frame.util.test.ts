import { describe, expect, it } from 'vitest';
import {
  decorationFrameBox,
  decorationFrameOverhang,
  shownDecorationFrame,
} from '~/components/UserAvatar/decoration-frame.util';

// The og share card draws the frame in pixels, so it must land where `decorationFrameStyle` puts it
// on the site: the same percentages, resolved against the avatar size.
describe('decorationFrameBox', () => {
  it('grows a legacy uniform offset around the centre', () => {
    // 200, not 100: at 100 a percentage and a pixel count are the same number.
    expect(decorationFrameBox(200, { offset: '30%' })).toEqual({
      left: -30,
      top: -30,
      width: 260,
      height: 260,
    });
  });

  it('scales per-side offsets from the 96px authoring size', () => {
    // Every side different, so a swapped side or axis lands somewhere else.
    expect(
      decorationFrameBox(192, { offsets: { top: -12, right: -6, bottom: -24, left: -3 } })
    ).toEqual({ left: -6, top: -24, width: 210, height: 264 });
  });

  it('keeps a -50 moderator fit in proportion at a small and a large avatar', () => {
    const offsets = { top: -50, right: -50, bottom: -20, left: -10 };
    expect(decorationFrameBox(96, { offsets })).toEqual({
      left: -10,
      top: -50,
      width: 156,
      height: 166,
    });
    expect(decorationFrameBox(24, { offsets })).toEqual({
      left: -2.5,
      top: -12.5,
      width: 39,
      height: 41.5,
    });
  });

  it('grows a pixel offset by that many pixels, as `calc(100% + 12px)` does', () => {
    expect(decorationFrameBox(92, { offset: '12px' })).toEqual({
      left: -6,
      top: -6,
      width: 104,
      height: 104,
    });
  });

  it('matches the avatar box with no offset, or one it cannot read', () => {
    const avatar = { left: 0, top: 0, width: 92, height: 92 };
    expect(decorationFrameBox(92, {})).toEqual(avatar);
    expect(decorationFrameBox(92, { offset: 'auto' })).toEqual(avatar);
  });
});

describe('decorationFrameOverhang', () => {
  it('is how far the frame reaches above the avatar, rounded up', () => {
    // A -36px creator-shop fit on the 170px profile-sidebar avatar: 63.75px above it.
    const offsets = { top: -36, right: -36, bottom: -36, left: -36 };
    expect(decorationFrameOverhang(170, { offsets })).toBe(64);
    expect(decorationFrameOverhang(200, { offset: '30%' })).toBe(30);
  });

  it('is 0 for a frame inside the avatar box', () => {
    expect(decorationFrameOverhang(96, { offsets: { top: 8, right: 0, bottom: 0, left: 0 } })).toBe(
      0
    );
    expect(decorationFrameOverhang(96, {})).toBe(0);
  });
});

describe('shownDecorationFrame', () => {
  const frame = { type: 'ProfileDecoration', data: { url: 'frame.png', offset: '30%' } };
  const badge = { type: 'Badge', data: { url: 'badge.png' } };

  it("is the user's ProfileDecoration data", () => {
    expect(
      shownDecorationFrame({
        deletedAt: null,
        cosmetics: [{ cosmetic: badge }, { cosmetic: frame }],
      })
    ).toEqual({ url: 'frame.png', offset: '30%' });
  });

  it('is nothing for a deleted user, a frame without an image, or no frame', () => {
    expect(shownDecorationFrame({ deletedAt: new Date(), cosmetics: [{ cosmetic: frame }] })).toBe(
      undefined
    );
    expect(
      shownDecorationFrame({
        cosmetics: [{ cosmetic: { type: 'ProfileDecoration', data: { offset: '30%' } } }],
      })
    ).toBe(undefined);
    expect(shownDecorationFrame({ cosmetics: [{ cosmetic: badge }] })).toBe(undefined);
  });
});
