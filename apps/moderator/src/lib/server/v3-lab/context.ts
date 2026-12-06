import { sql } from 'kysely';
import { KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { unpackNsfwAxes } from '@civitai/shared/nsfw-axes';
import { dbRead } from '../db';
import type { LabContext } from '$lib/v3-lab';

/**
 * V1's level, the mod lock, the V2 shadow axes and the Knights' settled answer for each image.
 * Call only with ids `routedToGeneral` passed.
 */
export async function readLabContext(imageIds: number[]): Promise<Map<number, LabContext>> {
  if (!imageIds.length) return new Map();
  const [images, knights] = await Promise.all([
    dbRead
      .selectFrom('Image')
      .select(['id', 'nsfwLevel', 'nsfwLevelLocked'])
      // Not in the generated types (`@no-type`).
      .select(sql<number | null>`"nsfwAxes"`.as('nsfwAxes'))
      .where('id', 'in', imageIds)
      .execute(),
    dbRead
      .selectFrom('KnightsQueueItem')
      .select(['imageId', 'resolvedValue'])
      .where('imageId', 'in', imageIds)
      .where('questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      .where('resolvedValue', 'is not', null)
      .orderBy('resolvedAt', 'asc')
      .execute(),
  ]);
  // Ascending, so the newest settled answer is the one left in the map.
  const knightsBy = new Map(knights.map((k) => [k.imageId, k.resolvedValue]));
  return new Map(
    images.map((i) => {
      let axes = null;
      try {
        axes = unpackNsfwAxes(i.nsfwAxes);
      } catch {
        // A malformed value shows as unrated rather than failing the batch.
      }
      return [
        i.id,
        {
          v1NsfwLevel: i.nsfwLevel,
          modLocked: i.nsfwLevelLocked,
          v2: axes && { sexual: axes.sexual, violence: axes.violence, moderator: axes.moderator },
          knights: knightsBy.get(i.id) ?? null,
        },
      ];
    })
  );
}
