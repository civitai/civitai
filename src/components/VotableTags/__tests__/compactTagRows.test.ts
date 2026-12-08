import { describe, expect, it } from 'vitest';
import { countFittingItems } from '~/components/VotableTags/compactTagRows';

// A 450px sidebar, 4px gaps, a 40px "+N" and a 30px "⋯".
const fit = (itemWidths: number[], leadingWidths: number[] = []) =>
  countFittingItems({
    leadingWidths,
    itemWidths,
    tailWidths: [40, 30],
    containerWidth: 450,
    gap: 4,
    rows: 2,
  });

describe('countFittingItems', () => {
  it('shows every tag when they all fit, reserving room for "⋯" only', () => {
    // Six 122px tags fill two rows exactly with "⋯" beside them; "+N" would push one out.
    expect(fit(Array(6).fill(122))).toBe(6);
  });

  it('keeps room for "+N" and "⋯" when some tags must hide', () => {
    expect(fit(Array(10).fill(122))).toBe(5);
  });

  it('counts the leading rating badge inside the two rows', () => {
    expect(fit(Array(10).fill(122), [122])).toBe(4);
  });
});
