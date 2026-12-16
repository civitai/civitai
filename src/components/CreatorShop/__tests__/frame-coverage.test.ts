import { describe, expect, it } from 'vitest';
import { avatarVisiblePercent } from '~/components/CreatorShop/Review/frame-coverage';

const SIZE = 96;

// A frame image whose pixels are opaque wherever `covers(x, y)` says.
const frame = (covers: (x: number, y: number) => boolean) => {
  const rgba = new Uint8ClampedArray(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE; x++) if (covers(x, y)) rgba[(y * SIZE + x) * 4 + 3] = 255;
  return rgba;
};

describe('avatarVisiblePercent', () => {
  it('reports a fully transparent frame as leaving the whole avatar visible', () => {
    expect(
      avatarVisiblePercent(
        frame(() => false),
        SIZE
      )
    ).toBe(100);
  });

  it('ignores art outside the avatar circle, which hides nothing', () => {
    const cornersOnly = frame((x, y) => (x + 0.5 - 48) ** 2 + (y + 0.5 - 48) ** 2 > 48 ** 2);
    expect(avatarVisiblePercent(cornersOnly, SIZE)).toBe(100);
  });

  it('flags a frame covering the left half as leaving about half visible', () => {
    expect(
      avatarVisiblePercent(
        frame((x) => x < SIZE / 2),
        SIZE
      )
    ).toBe(50);
  });

  it('reports a solid frame as hiding the avatar', () => {
    expect(
      avatarVisiblePercent(
        frame(() => true),
        SIZE
      )
    ).toBe(0);
  });
});
