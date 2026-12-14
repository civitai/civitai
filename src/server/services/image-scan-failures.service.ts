import type { DB } from '@civitai/db-schema/kysely';
import type { Kysely } from 'kysely';
import { scanFailureKind } from '~/server/common/image-visibility';
import { ImageIngestionStatus, type MediaType } from '~/shared/utils/prisma/enums';

/**
 * A page of `userId`'s own media whose scan failed before it was rated, so no feed lists it: in a
 * post, of one `type`, on the side of the profile's Draft/Published toggle. `count` is the total,
 * on the first page only.
 */
export async function getOwnScanFailurePage(
  db: Kysely<DB>,
  {
    userId,
    type,
    notPublished,
    cursor,
    limit,
  }: { userId: number; type: MediaType; notPublished?: boolean; cursor?: number; limit: number }
) {
  const own = db
    .selectFrom('Image as i')
    .innerJoin('Post as p', 'p.id', 'i.postId')
    .where('i.userId', '=', userId)
    .where('i.ingestion', '=', ImageIngestionStatus.Error)
    .where('i.nsfwLevel', '=', 0)
    .where('i.type', '=', type)
    .where('p.publishedAt', notPublished ? 'is' : 'is not', null);

  const [rows, count] = await Promise.all([
    own
      .select(['i.id', 'i.scanJobs'])
      .$if(cursor !== undefined, (q) => q.where('i.id', '<', cursor!))
      .orderBy('i.id', 'desc')
      .limit(limit + 1)
      .execute(),
    cursor === undefined
      ? own
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow()
          .then((row) => Number(row.count))
      : undefined,
  ]);

  const page = rows.slice(0, limit);
  return {
    items: page.map(({ id, scanJobs }) => ({ id, scanFailure: scanFailureKind(scanJobs) })),
    nextCursor: rows.length > limit ? page[page.length - 1].id : undefined,
    count,
  };
}
