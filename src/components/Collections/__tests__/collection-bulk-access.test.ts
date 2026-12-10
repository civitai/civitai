import { describe, expect, it } from 'vitest';
import {
  canSelectCollectionItems,
  ownItemsKindFor,
} from '~/components/Collections/collection-bulk-access';
import { CollectionType } from '~/shared/utils/prisma/enums';

// Pins who gets the collection page's bulk add (own-items picker) and bulk remove (select mode).

describe('ownItemsKindFor', () => {
  it('offers the own-items picker on model, article and post collections', () => {
    expect(
      [CollectionType.Model, CollectionType.Article, CollectionType.Post].map((type) =>
        ownItemsKindFor(type, {})
      )
    ).toEqual(['Model', 'Article', 'Post']);
  });

  it('offers none on a collection that takes no existing entries', () => {
    expect(
      ownItemsKindFor(CollectionType.Model, { existingEntriesDisabled: true })
    ).toBeUndefined();
  });

  it('leaves image and other collections to their own add flows', () => {
    expect(
      [CollectionType.Image, CollectionType.Music, CollectionType.Model3D, null].map((type) =>
        ownItemsKindFor(type, {})
      )
    ).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('canSelectCollectionItems', () => {
  const select = (
    permissions: { manage?: boolean } | undefined,
    isModerator = false,
    type: CollectionType | null = CollectionType.Image
  ) => canSelectCollectionItems({ type, permissions, isModerator });

  it('offers select mode to a manage holder and a moderator', () => {
    expect([select({ manage: true }), select({}, true)]).toEqual([true, true]);
  });

  it('withholds it from a contributor who may only remove their own items', () => {
    expect([select({ manage: false }), select(undefined)]).toEqual([false, false]);
  });

  it('withholds it where the grid has no card for the items', () => {
    expect([
      select({ manage: true }, false, CollectionType.Model3D),
      select({ manage: true }, false, null),
    ]).toEqual([false, false]);
  });
});
