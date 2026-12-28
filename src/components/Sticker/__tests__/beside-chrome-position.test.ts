import { describe, expect, test } from 'vitest';
import { besideChromePosition, intersectBoxes } from '~/components/Sticker/place-button-position';

// A 60px ornament on a 390x800 phone screen, its cluster 140x120. The page scrolls under a 60px
// header, so the visible area starts at 60.
const at = (left: number, top: number, size = 60) => ({
  left,
  top,
  right: left + size,
  bottom: top + size,
});
const base = {
  cluster: { width: 140, height: 120 },
  viewport: { width: 390, height: 800 },
  visible: { left: 0, right: 390, top: 60, bottom: 800 },
  tray: null,
  rotation: 0,
  knobOffset: 0.3,
  outset: 6,
  gap: 8,
  side: 'right' as const,
};

describe('besideChromePosition', () => {
  test('sits right of the ornament, clear of it, vertically centred', () => {
    const p = besideChromePosition({ ...base, sticker: at(60, 200) });
    expect(p.side).toBe('right');
    // ornament right edge 120 + outset 6 + gap 8
    expect(p.left).toBe(134);
    expect(p.top).toBe(230 - 60);
    expect(p.hidden).toBe(false);
  });

  test('goes left when the right would run off the screen, clear of the ornament', () => {
    const p = besideChromePosition({ ...base, sticker: at(300, 200) });
    expect(p.side).toBe('left');
    // ornament left edge 300 - outset 6 - gap 8
    expect(p.left + 140).toBe(286);
  });

  test('keeps the side it is on while that still fits', () => {
    // Centre of the screen: both sides fit, so the current one stays.
    expect(besideChromePosition({ ...base, sticker: at(165, 200), side: 'left' }).side).toBe(
      'left'
    );
    expect(besideChromePosition({ ...base, sticker: at(165, 200), side: 'right' }).side).toBe(
      'right'
    );
  });

  test('when neither side fits, takes the roomier one and stays on screen', () => {
    const narrow = { ...base, viewport: { width: 200, height: 800 } };
    const nearLeft = besideChromePosition({ ...narrow, sticker: at(40, 200), side: 'left' });
    expect(nearLeft.side).toBe('right');
    expect(nearLeft.left + 140).toBeLessThanOrEqual(192);
    const nearRight = besideChromePosition({ ...narrow, sticker: at(110, 200) });
    expect(nearRight.side).toBe('left');
    expect(nearRight.left).toBeGreaterThanOrEqual(8);
  });

  test('stays above a tray under it, and ignores one that is not', () => {
    const tray = { left: 0, right: 390, top: 700, bottom: 800 };
    expect(besideChromePosition({ ...base, tray, sticker: at(60, 620) }).top).toBe(700 - 8 - 120);
    const aside = { left: 0, right: 100, top: 700, bottom: 800 };
    expect(besideChromePosition({ ...base, tray: aside, sticker: at(60, 620) }).top).toBe(590);
  });

  test('never rides up over the header', () => {
    const p = besideChromePosition({ ...base, sticker: at(60, 40) });
    expect(p.top).toBe(60 + 8);
  });

  test('a rotated ornament pushes the cluster out past its corners', () => {
    // At 45deg the half-extent is (30 + 6 + 30 + 18) * cos45 = 59.4 from the centre at 90.
    const p = besideChromePosition({ ...base, rotation: 45, sticker: at(60, 200) });
    expect(p.left).toBeCloseTo(90 + 84 * Math.SQRT1_2 + 8, 5);
  });

  test('hidden once the ornament is under the header, under the tray, or off the screen', () => {
    expect(besideChromePosition({ ...base, sticker: at(60, 0) }).hidden).toBe(true);
    const tray = { left: 0, right: 390, top: 700, bottom: 800 };
    expect(besideChromePosition({ ...base, tray, sticker: at(60, 720) }).hidden).toBe(true);
    expect(besideChromePosition({ ...base, sticker: at(60, 900) }).hidden).toBe(true);
  });
});

describe('intersectBoxes', () => {
  test('is the overlap of the screen and every clipping box', () => {
    const screen = { left: 0, right: 390, top: 0, bottom: 800 };
    const scroller = { left: 0, right: 390, top: 60, bottom: 900 };
    const card = { left: 16, right: 374, top: -200, bottom: 500 };
    expect(intersectBoxes(screen, [scroller, card])).toEqual({
      left: 16,
      right: 374,
      top: 60,
      bottom: 500,
    });
    expect(intersectBoxes(screen, [])).toEqual(screen);
  });
});
