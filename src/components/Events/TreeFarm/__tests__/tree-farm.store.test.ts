import { describe, expect, it } from 'vitest';
import { useTreeFarmImagesStore } from '../tree-farm.store';

/**
 * The image viewer offers the ornament menu only on a tree that still takes ornaments. A tree
 * that fills, or ships off the line, stays known as a tree (its ornaments keep drawing) but closes.
 */
describe('syncLine', () => {
  const { syncLine } = useTreeFarmImagesStore.getState();
  const state = () => useTreeFarmImagesStore.getState();

  it('opens trees with room and closes a full one', () => {
    syncLine([
      { imageId: 1, status: 'line' },
      { imageId: 2, status: 'full' },
    ]);
    expect([...state().ids].sort()).toEqual([1, 2]);
    expect([...state().open]).toEqual([1]);
  });

  it('closes a tree that has left the line, and keeps it known as a tree', () => {
    syncLine([{ imageId: 1, status: 'line' }]);
    syncLine([{ imageId: 3, status: 'line' }]);
    expect(state().ids.has(1)).toBe(true);
    expect(state().open.has(1)).toBe(false);
    expect(state().open.has(3)).toBe(true);
  });

  it('keeps the line open when the private trees on the same page sync', () => {
    syncLine([{ imageId: 10, status: 'line' }]);
    syncLine([{ imageId: 20, status: 'line' }], 'private');
    expect([...state().open].sort((a, b) => a - b)).toEqual([10, 20]);
    syncLine([], 'private');
    expect([...state().open]).toEqual([10]);
  });
});
