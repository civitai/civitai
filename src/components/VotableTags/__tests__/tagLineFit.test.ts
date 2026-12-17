import { describe, expect, it } from 'vitest';
import { countFittingItems } from '~/components/VotableTags/tagLineFit';

// A 450px sidebar, 4px gaps, a 40px "+N" and, for signed-in viewers, a 30px "⋯".
const fit = (
  itemWidths: number[],
  { leadingWidths = [] as number[], tailWidths = [40, 30] } = {}
) => countFittingItems({ leadingWidths, itemWidths, tailWidths, containerWidth: 450, gap: 4 });

describe('countFittingItems', () => {
  it('shows every tag when they all fit, reserving room for "⋯" only', () => {
    // Five 80px tags and "⋯": 5 * 80 + 30 + 5 * 4 = 450, exactly full; "+N" would push one out.
    expect(fit(Array(5).fill(80))).toBe(5);
  });

  it('keeps room for "+N" and "⋯" when some tags must hide', () => {
    // Four tags + "+N" + "⋯" = 320 + 40 + 30 + 20 = 410; a fifth would need 494.
    expect(fit(Array(8).fill(80))).toBe(4);
  });

  it('gives a viewer without "⋯" its width and gap back', () => {
    // 95px tags. Without "⋯", four fit: 380 + 40 + 4 gaps = 436. With it, four would need 470.
    expect(fit(Array(8).fill(95), { tailWidths: [40] })).toBe(4);
    expect(fit(Array(8).fill(95))).toBe(3);
  });

  it('counts the leading rating badge on the row', () => {
    expect(fit(Array(8).fill(80), { leadingWidths: [80] })).toBe(3);
  });
});
