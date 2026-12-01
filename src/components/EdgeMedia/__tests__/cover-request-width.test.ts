import { describe, expect, it } from 'vitest';
import { coverRequestWidth } from '~/components/EdgeMedia/EdgeMedia.util';

describe('coverRequestWidth', () => {
  const CARD = 4 / 5;
  const meta = (width: unknown, height: unknown) => ({ metadata: { width, height } });

  it('asks for the card width when the picture is no wider than the 4:5 card', () => {
    expect(coverRequestWidth(meta(800, 1000), 450, CARD)).toBe(450);
    expect(coverRequestWidth(meta(600, 1200), 450, CARD)).toBe(450);
  });

  // A 2:1 cover at 450 wide comes back 225 tall and is stretched to fill a 562px-tall card.
  it('asks for enough width that a wide cover still fills the height', () => {
    expect(coverRequestWidth(meta(1000, 1000), 450, CARD)).toBe(563);
    expect(coverRequestWidth(meta(1600, 1000), 450, CARD)).toBe(900);
    expect(coverRequestWidth(meta(2000, 1000), 320, CARD)).toBe(800);
  });

  // A 2.5:1 article cover in a 96px square folder tile: at 96 wide it comes back 38 tall.
  it('fills the height of a box of the shape given', () => {
    expect(coverRequestWidth(meta(2500, 1000), 96, 1)).toBe(240);
    // Wider than a 4:5 card but not than a square: no extra width in the square.
    expect(coverRequestWidth(meta(900, 1000), 96, 1)).toBe(96);
  });

  it('stops at the cap however wide the picture', () => {
    expect(coverRequestWidth(meta(2000, 1000), 450, CARD)).toBe(1125);
    expect(coverRequestWidth(meta(4000, 1000), 450, CARD)).toBe(1200);
  });

  // About 6% of covers have no size in their metadata but do on the image row.
  it("takes the image row's own size first, then the metadata's", () => {
    expect(coverRequestWidth({ width: 2000, height: 1000, metadata: null }, 450, CARD)).toBe(1125);
    expect(
      coverRequestWidth(
        { width: 2000, height: 1000, metadata: { width: 800, height: 1000 } },
        450,
        CARD
      )
    ).toBe(1125);
    expect(coverRequestWidth({ width: null, height: null, ...meta(2000, 1000) }, 450, CARD)).toBe(
      1125
    );
  });

  it('does not stretch a video, which is transcoded at the width asked for', () => {
    expect(coverRequestWidth({ type: 'video', ...meta(1920, 1080) }, 450, CARD)).toBe(450);
    expect(coverRequestWidth({ type: 'image', ...meta(1920, 1080) }, 450, CARD)).toBe(1000);
  });

  it('falls back to a fixed width without a usable size', () => {
    expect(coverRequestWidth({ metadata: null }, 450, CARD)).toBe(320);
    expect(coverRequestWidth({}, 450, CARD)).toBe(320);
    expect(coverRequestWidth(meta(2000, 0), 450, CARD)).toBe(320);
    expect(coverRequestWidth(meta(0, 1000), 450, CARD)).toBe(320);
    expect(coverRequestWidth(meta('2000', 1000), 450, CARD)).toBe(320);
  });
});
