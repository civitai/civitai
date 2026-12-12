import { describe, expect, it } from 'vitest';
import { FIT, MAX_ZOOM, panBy, zoomAt } from '../zoom-pan';

describe('zoomAt', () => {
  it('keeps the point under the pointer where it was', () => {
    const view = zoomAt(FIT, 2, 100, 50);
    // The point 100,50 from centre maps to (100 - x) / scale before and after.
    expect(view).toEqual({ scale: 2, x: -100, y: -50 });
  });

  it('stops at the bounds, and recentres at fit', () => {
    expect(zoomAt({ scale: 6, x: 10, y: 10 }, 10, 0, 0).scale).toBe(MAX_ZOOM);
    expect(zoomAt({ scale: 2, x: 40, y: -30 }, 0.1, 5, 5)).toEqual(FIT);
  });
});

describe('panBy', () => {
  it('pans a zoomed view and leaves a fitted one alone', () => {
    expect(panBy({ scale: 2, x: 0, y: 0 }, 5, -3)).toEqual({ scale: 2, x: 5, y: -3 });
    expect(panBy(FIT, 5, -3)).toBe(FIT);
  });
});
