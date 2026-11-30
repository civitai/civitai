import { chunk } from 'lodash-es';
import { BULK_SAVE_MAX_ITEMS } from '~/server/schema/collection.schema';
import type { FolderRowSchema } from '~/server/schema/profile-folders.schema';
import type { FolderItemRef } from '~/server/services/profile-folder-reads.service';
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

const idsField = { Image: 'imageIds', Model: 'modelIds', Article: 'articleIds' } as const;

/** One `bulkSaveItems` call per item type, chunked to BULK_SAVE_MAX_ITEMS: its schema accepts exactly one id list per call. */
export function folderAddBatches(collectionId: number, added: FolderItemRef[]) {
  return (['Image', 'Model', 'Article'] as const).flatMap((type) =>
    chunk(
      added.filter((item) => item.type === type).map((item) => item.id),
      BULK_SAVE_MAX_ITEMS
    ).map((ids) => ({ collectionId, [idsField[type]]: ids }))
  );
}
