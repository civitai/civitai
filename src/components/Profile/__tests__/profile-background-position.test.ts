import { describe, expect, it } from 'vitest';
import { backgroundPositionY } from '~/components/Profile/ProfilePageCustomization';

describe('backgroundPositionY', () => {
  it('shows the top of the image at the top of the page and its bottom at the bottom', () => {
    expect(backgroundPositionY(0, 3000, 1000)).toBe('0%');
    expect(backgroundPositionY(1000, 3000, 1000)).toBe('50%');
    expect(backgroundPositionY(2000, 3000, 1000)).toBe('100%');
  });

  it('stays in range through touch overscroll', () => {
    expect(backgroundPositionY(-80, 3000, 1000)).toBe('0%');
    expect(backgroundPositionY(2080, 3000, 1000)).toBe('100%');
  });

  it('pins to the top when the page does not scroll', () => {
    expect(backgroundPositionY(0, 800, 800)).toBe('0%');
  });
});
