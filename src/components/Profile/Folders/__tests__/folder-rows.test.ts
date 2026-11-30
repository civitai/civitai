import { describe, expect, it } from 'vitest';
import { folderAddBatches, rowsWithFolderToggled } from '~/components/Profile/Folders/folder-rows';
import { bulkSaveCollectionItemsInput } from '~/server/schema/collection.schema';
import type { ProfileFolderRow } from '~/server/services/profile-folders.service';

const folder = (id: number, hidden = false) =>
  ({
    id,
    name: `f${id}`,
    description: null,
    read: 'Public',
    hidden,
    counts: {},
    preview: [],
  } as never);

const rows: ProfileFolderRow[] = [
  { id: 'r1', name: 'Styles', folders: [folder(10), folder(11, true)] },
  { id: null, name: '', folders: [folder(12)] },
];

describe('rowsWithFolderToggled', () => {
  it('hides only the folder that was switched, leaving the others as they were', () => {
    expect(rowsWithFolderToggled(rows, { id: 10, hidden: false })).toEqual([
      {
        id: 'r1',
        name: 'Styles',
        folders: [
          { id: 10, hidden: true },
          { id: 11, hidden: true },
        ],
      },
      { id: 'top1', name: '', folders: [{ id: 12 }] },
    ]);
  });

  it('shows a hidden folder again', () => {
    expect(rowsWithFolderToggled(rows, { id: 11, hidden: true })[0].folders).toEqual([
      { id: 10 },
      { id: 11 },
    ]);
  });
});

describe('folderAddBatches', () => {
  it('sends each item type in its own call, every one valid for bulkSaveItems', () => {
    const batches = folderAddBatches(7, [
      { type: 'Image', id: 1 },
      { type: 'Model', id: 2 },
      { type: 'Image', id: 3 },
      { type: 'Article', id: 4 },
    ]);
    expect(batches).toEqual([
      { collectionId: 7, imageIds: [1, 3] },
      { collectionId: 7, modelIds: [2] },
      { collectionId: 7, articleIds: [4] },
    ]);
    for (const batch of batches)
      expect(bulkSaveCollectionItemsInput.safeParse(batch).success).toBe(true);
  });

  it('sends nothing when nothing was added', () => {
    expect(folderAddBatches(7, [])).toEqual([]);
  });
});
