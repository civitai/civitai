import type { Kysely } from 'kysely';
import { ORCHESTRATOR_RETENTION_DAYS } from '@civitai/shared/orchestrator-retention';
import type { DB } from '@civitai/db-schema/kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';

/** Orchestrator workflows leave the queue after their retention, so an older row can never be shown. */
export const GENERATED_IMAGE_SOURCE_TTL_DAYS = ORCHESTRATOR_RETENTION_DAYS;

function cutoff() {
  return new Date(Date.now() - GENERATED_IMAGE_SOURCE_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * The given generator outputs that are on one of the user's published or scheduled posts. An image a hold kept
 * as Blocked after its owner deleted it is excluded: its post stays published and no cascade ran.
 */
export async function getPostedOutputBlobIds(
  { userId, blobIds }: { userId: number; blobIds: string[] },
  db: Kysely<DB> = kyselyRead
) {
  if (!blobIds.length) return [];
  const rows = await db
    .selectFrom('GeneratedImageSource as s')
    .innerJoin('Image as i', 'i.id', 's.imageId')
    .innerJoin('Post as p', 'p.id', 'i.postId')
    .select('s.blobId')
    .distinct()
    .where('s.blobId', 'in', blobIds)
    .where('s.createdAt', '>', cutoff())
    .where('p.userId', '=', userId)
    .where('p.publishedAt', 'is not', null)
    .where('i.ingestion', '!=', 'Blocked')
    .execute();
  return rows.map((r) => r.blobId);
}

export async function purgeExpiredGeneratedImageSources({
  db = kyselyWrite,
  batch = 5000,
  maxBatches = 100,
}: { db?: Kysely<DB>; batch?: number; maxBatches?: number } = {}) {
  const before = cutoff();
  let deleted = 0;
  for (let i = 0; i < maxBatches; i++) {
    const result = await db
      .deleteFrom('GeneratedImageSource')
      .where(
        'imageId',
        'in',
        db
          .selectFrom('GeneratedImageSource')
          .select('imageId')
          .where('createdAt', '<', before)
          .limit(batch)
      )
      .executeTakeFirst();
    const n = Number(result.numDeletedRows ?? 0);
    deleted += n;
    if (n < batch) break;
  }
  return deleted;
}
