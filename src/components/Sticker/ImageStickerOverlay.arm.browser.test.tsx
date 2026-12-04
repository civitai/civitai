import { describe, expect, test } from 'vitest';
import { nextArmed } from '~/components/Sticker/ImageStickerOverlay';

describe('nextArmed', () => {
  test('by default, leaving the screen disarms so coming back replays the reveal', () => {
    expect(nextArmed(false, 0.7, false)).toBe(true);
    expect(nextArmed(true, 0, false)).toBe(false);
  });

  test('with revealOnce, leaving the screen leaves the stickers shown', () => {
    expect(nextArmed(false, 0.7, true)).toBe(true);
    expect(nextArmed(true, 0, true)).toBe(true);
  });

  test('between the thresholds nothing changes', () => {
    expect(nextArmed(false, 0.3, false)).toBe(false);
    expect(nextArmed(true, 0.3, false)).toBe(true);
  });
});
