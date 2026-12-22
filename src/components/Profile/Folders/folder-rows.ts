import { chunk } from 'lodash-es';
import { BULK_SAVE_MAX_ITEMS } from '~/server/schema/collection.schema';
import type { FolderRowSchema } from '~/server/schema/profile-folders.schema';
import type { FolderItemRef } from '~/server/services/profile-folder-reads.service';
import { CollectionType } from '~/shared/utils/prisma/enums';
import type { ProfileFolderRow } from '~/server/services/profile-folders.service';

/**
 * The rows as shown with one folder's visibility flipped, in the shape `setRows` saves. A row
 * with no id (the trailing untitled row of unplaced folders) is saved as a row of its own.
 */
export function rowsWithFolderToggled(
  rows: ProfileFolderRow[],
  folder: { id: number; hidden: boolean }
): FolderRowSchema[] {
  return rows.map((row, i) => ({
    id: row.id ?? `top${i}`,
    name: row.name,
    folders: row.folders.map((f) => {
      const hidden = f.id === folder.id ? !folder.hidden : f.hidden;
      return hidden ? { id: f.id, hidden: true } : { id: f.id };
    }),
  }));
}

const idsField = {
  Image: 'imageIds',
  Model: 'modelIds',
  Article: 'articleIds',
  Post: 'postIds',
} as const;

/** One `bulkSaveItems` call per item type, chunked to BULK_SAVE_MAX_ITEMS: its schema accepts exactly one id list per call. */
export function folderAddBatches(collectionId: number, added: FolderItemRef[]) {
  return (['Image', 'Model', 'Article', 'Post'] as const).flatMap((type) =>
    chunk(
      added.filter((item) => item.type === type).map((item) => item.id),
      BULK_SAVE_MAX_ITEMS
    ).map((ids) => ({ collectionId, [idsField[type]]: ids }))
  );
}

/** `removeFromCollection` calls for many ids of one type, chunked to the schema's cap. */
export function removeBatches(collectionId: number, type: CollectionType, ids: number[]) {
  return chunk(ids, BULK_SAVE_MAX_ITEMS).map((itemIds) => ({ collectionId, itemIds, type }));
}

const idField = {
  Image: 'imageId',
  Model: 'modelId',
  Article: 'articleId',
  Post: 'postId',
} as const;

/** One item into some of the caller's folders and out of others, as `collection.saveItem` takes it. */
export const folderSavePayload = (
  { type, id }: FolderItemRef,
  addTo: number[],
  removeFrom: number[]
) => ({
  type: CollectionType[type],
  [idField[type]]: id,
  collections: addTo.map((collectionId) => ({ collectionId })),
  removeFromCollectionIds: removeFrom,
});

/**
 * The Overview's Folders section: the owner's picks in their order, else every folder in the
 * Folders tab's order. Hidden folders stay off it, as they are for visitors.
 */
export function overviewFolders(rows: ProfileFolderRow[], folderIds: number[] | undefined) {
  const shown = rows.flatMap((row) => row.folders).filter((folder) => !folder.hidden);
  if (!folderIds?.length) return shown;
  const byId = new Map(shown.map((folder) => [folder.id, folder]));
  return folderIds.flatMap((id) => byId.get(id) ?? []);
}
