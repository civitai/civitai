import { describe, expect, test } from 'vitest';
import { besideChromePosition } from '~/components/Sticker/place-button-position';

// A 60px ornament on a 390x800 phone screen, its cluster 140x120.
const at = (left: number, top: number, size = 60) => ({
  left,
  top,
  right: left + size,
  bottom: top + size,
});
const base = {
  cluster: { width: 140, height: 120 },
  viewport: { width: 390, height: 800 },
  clip: { left: 16, right: 374, top: 100, bottom: 500 },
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

  test('goes left when the right would run off the screen, and is not cut off', () => {
    const p = besideChromePosition({ ...base, sticker: at(300, 200) });
    expect(p.side).toBe('left');
    expect(p.left + 140).toBeLessThanOrEqual(300 - 6);
    expect(p.left).toBeGreaterThanOrEqual(8);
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

  test('stays on screen when neither side fits', () => {
    const p = besideChromePosition({
      ...base,
      viewport: { width: 200, height: 800 },
      sticker: at(70, 200),
    });
    expect(p.left).toBeGreaterThanOrEqual(8);
    expect(p.left + 140).toBeLessThanOrEqual(192);
  });

  test('stays above the tray and below the top of the screen', () => {
    const tray = { left: 0, right: 390, top: 700, bottom: 800 };
    expect(besideChromePosition({ ...base, tray, sticker: at(60, 660) }).top).toBe(700 - 8 - 120);
    expect(besideChromePosition({ ...base, sticker: at(60, -20) }).top).toBe(8);
  });

  test('a rotated ornament pushes the cluster out past its corners', () => {
    const level = besideChromePosition({ ...base, sticker: at(60, 200) }).left;
    const turned = besideChromePosition({ ...base, rotation: 45, sticker: at(60, 200) }).left;
    expect(turned).toBeGreaterThan(level);
  });

  test('hidden once the ornament is scrolled out of its card or off the screen', () => {
    expect(besideChromePosition({ ...base, sticker: at(60, 40) }).hidden).toBe(true);
    expect(besideChromePosition({ ...base, clip: null, sticker: at(60, 900) }).hidden).toBe(true);
  });
});
