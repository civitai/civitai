import type { Kysely } from 'kysely';
import { ORCHESTRATOR_RETENTION_DAYS } from '@civitai/shared/orchestrator-retention';
import type { DB } from '@civitai/db-schema/kysely';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';

/** Orchestrator workflows leave the queue after their retention, so an older row can never be shown. */
export const GENERATED_IMAGE_SOURCE_TTL_DAYS = ORCHESTRATOR_RETENTION_DAYS;

export type PostedOutput = { blobId: string; entered: boolean };

function cutoff() {
  return new Date(Date.now() - GENERATED_IMAGE_SOURCE_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * The given generator outputs that are on one of the user's published or scheduled posts, each marked
 * `entered` when one of its images is the user's Crucible entry. An image a hold kept as Blocked after
 * its owner deleted it is excluded: its post stays published and no cascade ran.
 */
export async function getPostedOutputs(
  { userId, blobIds }: { userId: number; blobIds: string[] },
  db: Kysely<DB> = kyselyRead
): Promise<PostedOutput[]> {
  if (!blobIds.length) return [];
  const rows = await db
    .selectFrom('GeneratedImageSource as s')
    .innerJoin('Image as i', 'i.id', 's.imageId')
    .innerJoin('Post as p', 'p.id', 'i.postId')
    .select((eb) => [
      's.blobId',
      eb
        .exists(
          eb
            .selectFrom('CrucibleEntry as ce')
            .select('ce.id')
            .whereRef('ce.imageId', '=', 's.imageId')
            .where('ce.userId', '=', userId)
        )
        .as('entered'),
    ])
    .where('s.blobId', 'in', blobIds)
    .where('s.createdAt', '>', cutoff())
    .where('p.userId', '=', userId)
    .where('p.publishedAt', 'is not', null)
    .where('i.ingestion', '!=', 'Blocked')
    .execute();

  const entered = new Map<string, boolean>();
  for (const { blobId, entered: isEntry } of rows)
    entered.set(blobId, entered.get(blobId) || !!isEntry);
  return [...entered].map(([blobId, isEntry]) => ({ blobId, entered: isEntry }));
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
