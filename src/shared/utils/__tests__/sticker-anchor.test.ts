import { describe, expect, it, test } from 'vitest';
import {
  parseStickerAnchor,
  parseStickerContentScale,
  STICKER_CONTENT_SCALE_MAX,
  STICKER_CONTENT_SCALE_MIN,
} from '~/shared/utils/sticker-anchor';
import {
  scaleForContent,
  STICKER_PLACEMENT_MAX_SCALE,
  STICKER_PLACEMENT_MIN_SCALE,
} from '~/shared/utils/sticker-placement';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';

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

describe('parseStickerContentScale', () => {
  const ornament = (contentScale: unknown) => ({
    event: TREE_FARM_2026_EVENT,
    ornament: true,
    contentScale,
  });

  it("reads an ornament's longest side, bounded so a bad value cannot blow it up or shrink it away", () => {
    expect(parseStickerContentScale(ornament(0.8))).toBe(0.8);
    expect(parseStickerContentScale(ornament(1.5))).toBe(1.5);
    expect(parseStickerContentScale(ornament(0.01))).toBe(STICKER_CONTENT_SCALE_MIN);
    expect(parseStickerContentScale(ornament(30))).toBe(STICKER_CONTENT_SCALE_MAX);
    expect(parseStickerContentScale(ornament('0.5'))).toBe(1);
    expect(parseStickerContentScale(null)).toBe(1);
  });

  it('is 1 for a sticker that is not an ornament, whose server cap does not divide', () => {
    expect(parseStickerContentScale({ contentScale: 0.8 })).toBe(1);
  });
});

describe('scaleForContent', () => {
  it("divides a limit by the art's longest side, inside the placement bounds", () => {
    expect(scaleForContent(0.15, 0.5)).toBeCloseTo(0.3);
    expect(scaleForContent(0.3, 1.5)).toBeCloseTo(0.2);
    expect(scaleForContent(0.25, 0.5)).toBe(STICKER_PLACEMENT_MAX_SCALE);
    expect(scaleForContent(0.09, 2)).toBe(STICKER_PLACEMENT_MIN_SCALE);
    expect(scaleForContent(0.15)).toBe(0.15);
  });
});
