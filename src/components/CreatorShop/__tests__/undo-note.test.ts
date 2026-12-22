import { describe, expect, it } from 'vitest';
import { noteForSelection } from '~/components/CreatorShop/Review/undo-note';

describe('noteForSelection', () => {
  const restore = { itemId: 5, note: 'Traced from a stock photo' };

  it('restores an undone verdict note on the item it was written for', () => {
    expect(noteForSelection(restore, 5, '')).toBe('Traced from a stock photo');
  });

  it('never carries an undone verdict note onto another item', () => {
    expect(noteForSelection(restore, 6, 'Saved reason')).toBe('Saved reason');
    expect(noteForSelection(restore, null, '')).toBe('');
  });
});
