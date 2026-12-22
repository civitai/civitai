import { describe, expect, it } from 'vitest';
import { collectionItemAddedByIdForViewer } from '~/server/utils/collection-item-adder';

const ADDER = 41;
const none = { isOwner: false, manage: false };

describe('collectionItemAddedByIdForViewer', () => {
  it('hides the adder from a viewer who neither owns nor manages the collection', () => {
    expect(
      collectionItemAddedByIdForViewer({ addedById: ADDER, permissions: none, viewerId: 7 })
    ).toBeNull();
  });

  it('hides the adder from a signed-out viewer', () => {
    expect(
      collectionItemAddedByIdForViewer({ addedById: ADDER, permissions: none, viewerId: undefined })
    ).toBeNull();
  });

  it('keeps the id on the viewer’s own item, so they can remove it', () => {
    expect(
      collectionItemAddedByIdForViewer({ addedById: ADDER, permissions: none, viewerId: ADDER })
    ).toBe(ADDER);
  });

  it('shows the adder to the owner', () => {
    expect(
      collectionItemAddedByIdForViewer({
        addedById: ADDER,
        permissions: { isOwner: true, manage: true },
        viewerId: 1,
      })
    ).toBe(ADDER);
  });

  it('shows the adder to a manager', () => {
    expect(
      collectionItemAddedByIdForViewer({
        addedById: ADDER,
        permissions: { isOwner: false, manage: true },
        viewerId: 2,
      })
    ).toBe(ADDER);
  });

  it('shows the adder to an owner even without the manage flag', () => {
    expect(
      collectionItemAddedByIdForViewer({
        addedById: ADDER,
        permissions: { isOwner: true, manage: false },
        viewerId: 1,
      })
    ).toBe(ADDER);
  });

  it('answers null for an item with no recorded adder, even to the owner', () => {
    expect(
      collectionItemAddedByIdForViewer({
        addedById: null,
        permissions: { isOwner: true, manage: true },
        viewerId: 1,
      })
    ).toBeNull();
  });
});
