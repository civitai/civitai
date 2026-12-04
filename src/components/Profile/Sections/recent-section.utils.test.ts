import { describe, expect, it } from 'vitest';
import { getRecentTileLayout } from './recent-section.utils';

describe('getRecentTileLayout', () => {
  it('shows a 2:3 portrait at its own ratio instead of a landscape crop', () => {
    const layout = getRecentTileLayout({ width: 832, height: 1248 });
    expect(layout.imageRatio).toBeCloseTo(2 / 3);
    expect(layout.articleRatio).toBe(2);
    expect(layout.columns).toBe(`${2 / 3}fr 2fr`);
  });

  it('keeps the 2.2:1 tile beside a 1.1:1 article for wide images', () => {
    const layout = getRecentTileLayout({ width: 1920, height: 600 });
    expect(layout.imageRatio).toBe(2.2);
    expect(layout.articleRatio).toBeCloseTo(1.1);
    expect(layout.mediaWidth).toBe(1080);
  });

  it('clamps very tall images so the tile never collapses to a sliver', () => {
    expect(getRecentTileLayout({ width: 400, height: 2000 }).imageRatio).toBe(9 / 16);
  });

  it('keeps the article beside a portrait no wider than 2:1, which stacks full width on mobile', () => {
    expect(getRecentTileLayout({ width: 9, height: 16 }).articleRatio).toBe(2);
  });

  it('falls back to the landscape tile when dimensions are missing', () => {
    expect(getRecentTileLayout({ width: null, height: null }).imageRatio).toBe(2.2);
  });

  it('fetches a narrower source for a narrower tile, but never below a feed card', () => {
    expect(getRecentTileLayout({ width: 4, height: 3 }).mediaWidth).toBe(655);
    expect(getRecentTileLayout({ width: 2, height: 3 }).mediaWidth).toBe(450);
  });
});
