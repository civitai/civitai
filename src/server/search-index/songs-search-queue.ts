import { SONGS_SEARCH_INDEX } from '~/server/common/constants';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { SearchIndexUpdate } from '~/server/search-index/SearchIndexUpdate';

/**
 * Queues songs for the songs index's next sync, without loading its processor (which reads the
 * image services, so importing it from them would close a cycle). An update re-runs eligibility,
 * so a song that stopped qualifying leaves the index; pass `delete` only for a deleted song.
 */
export async function queueSongSearchUpdate(ids: number[], action: 'update' | 'delete' = 'update') {
  if (!ids.length) return;
  await SearchIndexUpdate.queueUpdate({
    indexName: SONGS_SEARCH_INDEX,
    items: [...new Set(ids)].map((id) => ({
      id,
      action:
        action === 'delete'
          ? SearchIndexUpdateQueueAction.Delete
          : SearchIndexUpdateQueueAction.Update,
    })),
  });
}

/**
 * For the image search hook (`queueImageSearchIndexUpdate`): queues the songs among `ids`, so an
 * ordinary image's update costs one primary-key read and nothing in the songs queue. On a delete,
 * an id whose row is already gone is queued for removal too, since its type can no longer be read.
 */
export async function queueSongSearchForImages(
  ids: number[],
  action: SearchIndexUpdateQueueAction
) {
  if (!ids.length) return;
  const rows = await dbWrite.$queryRaw<{ id: number; type: string }[]>`
    SELECT id, type::text FROM "Image" WHERE id = ANY(${ids}::int[])
  `;
  const songIds = rows.filter((r) => r.type === 'audio').map((r) => r.id);
  const found = new Set(rows.map((r) => r.id));
  const goneIds =
    action === SearchIndexUpdateQueueAction.Delete ? ids.filter((id) => !found.has(id)) : [];
  // An existing song re-runs eligibility either way: unpublished or held, it leaves the index.
  await queueSongSearchUpdate(songIds);
  await queueSongSearchUpdate(goneIds, 'delete');
}
