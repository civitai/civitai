import { describe, expect, test } from 'vitest';
import { parseStickerAnchor } from '~/shared/utils/sticker-anchor';

describe('parseStickerAnchor', () => {
  test('reads the anchor from cosmetic data', () => {
    expect(parseStickerAnchor({ url: 'a.png', anchor: { x: 0.1, y: -0.4 } })).toEqual({
      x: 0.1,
      y: -0.4,
    });
  });

  test('keeps the anchor inside the artwork', () => {
    expect(parseStickerAnchor({ anchor: { x: 3, y: -2 } })).toEqual({ x: 0.5, y: -0.5 });
  });

  test('treats a missing or unusable axis as centred', () => {
    expect(parseStickerAnchor({ anchor: { y: -0.3 } })).toEqual({ x: 0, y: -0.3 });
    expect(parseStickerAnchor({ anchor: { x: 'left', y: Number.NaN } })).toBeUndefined();
  });

  test.each([undefined, null, 'x', {}, { anchor: null }, { anchor: { x: 0, y: 0 } }])(
    'is undefined for %j, so the sticker is pinned by its centre',
    (data) => {
      expect(parseStickerAnchor(data)).toBeUndefined();
    }
  );
});
