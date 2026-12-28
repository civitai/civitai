import { describe, expect, test } from 'vitest';
import type { PeekToggleCorner } from '~/components/Sticker/peek-toggle-corner';
import { peekTogglePlacement } from '~/components/Sticker/peek-toggle-corner';

const peekToggleCorner = (stickers: { x: number; y: number }[], taken?: PeekToggleCorner[]) =>
  peekTogglePlacement(stickers, taken).corner;

describe('peekTogglePlacement', () => {
  test('nothing pending keeps the top-right corner', () => {
    expect(peekToggleCorner([])).toBe('top-right');
  });

  test('a sticker near the top-right moves the toggle to the top-left', () => {
    expect(peekToggleCorner([{ x: 0.85, y: 0.1 }])).toBe('top-left');
  });

  test('a taken corner is skipped: a sticker at the top-right and a hat at the top-left', () => {
    expect(peekToggleCorner([{ x: 0.85, y: 0.1 }], ['top-left'])).toBe('bottom-right');
  });

  test('the crowded fallback keeps out of a taken corner too', () => {
    const everywhere = [
      { x: 0.9, y: 0.1 },
      { x: 0.1, y: 0.9 },
      { x: 0.9, y: 0.9 },
      { x: 0.35, y: 0.3 },
    ];
    expect(peekToggleCorner(everywhere)).toBe('top-left');
    expect(peekToggleCorner(everywhere, ['top-left'])).not.toBe('top-left');
  });

  test('with every corner crowded it takes the one farthest from its nearest sticker', () => {
    expect(
      peekToggleCorner([
        { x: 0.9, y: 0.1 },
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.9 },
        { x: 0.3, y: 0.75 },
      ])
    ).toBe('bottom-left');
  });

  test('on a narrow portrait card a sticker at the top centre sends the toggle to the bottom', () => {
    const topCentre = [{ x: 0.5, y: 0.1 }];
    expect(peekTogglePlacement(topCentre, [], 330)).toEqual({
      corner: 'bottom-right',
      compact: false,
    });
    // On a wide image the labelled pill stays clear of it from the top-right.
    expect(peekTogglePlacement(topCentre, [], 1000).corner).toBe('top-right');
  });

  test('draws the toggle compact when every corner covers a sticker', () => {
    const corners = [
      { x: 0.9, y: 0.1 },
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.9 },
      { x: 0.1, y: 0.9 },
    ];
    expect(peekTogglePlacement(corners).compact).toBe(true);
    expect(peekTogglePlacement([]).compact).toBe(false);
  });
});
