import { kyselyWrite } from '~/server/db/kyselyDb';
import type { SetFolderShowcaseInput } from '~/server/schema/profile-folders.schema';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { CollectionMode } from '~/shared/utils/prisma/enums';

/**
 * Sets what the caller's folder card shows, in order: the first item is its cover. Every other
 * item of the folder stops being showcased. `showcasedAt` carries the order (`folderCardOrder`),
 * so the items get one millisecond apart.
 */
export async function setFolderShowcase({
  userId,
  folderId,
  collectionItemIds,
}: SetFolderShowcaseInput & { userId: number }) {
  return kyselyWrite.transaction().execute(async (tx) => {
    // Locked, so two saves cannot interleave into a showcase holding both.
    const folder = await tx
      .selectFrom('Collection')
      .select('id')
      .where('id', '=', folderId)
      .where('userId', '=', userId)
      .where('mode', '=', CollectionMode.Folder)
      .forUpdate()
      .executeTakeFirst();
    if (!folder) throw throwNotFoundError('Folder not found');

    if (collectionItemIds.length) {
      const found = await tx
        .selectFrom('CollectionItem')
        .select('id')
        .where('collectionId', '=', folderId)
        .where('id', 'in', collectionItemIds)
        .where('status', '=', 'ACCEPTED')
        .execute();
      if (found.length !== collectionItemIds.length)
        throw throwNotFoundError('Item not found in this folder');
    }

    await tx
      .updateTable('CollectionItem')
      .set({ showcasedAt: null })
      .where('collectionId', '=', folderId)
      .where('showcasedAt', 'is not', null)
      .execute();
    const start = Date.now();
    for (const [index, id] of collectionItemIds.entries())
      await tx
        .updateTable('CollectionItem')
        .set({ showcasedAt: new Date(start + index) })
        .where('id', '=', id)
        .execute();
    return { collectionItemIds };
  });
}
