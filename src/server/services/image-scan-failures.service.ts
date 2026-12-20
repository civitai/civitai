import type { DB } from '@civitai/db-schema/kysely';
import type { Kysely } from 'kysely';
import {
  hasPermanentScanFailure,
  scanFailureKind,
  type ScanFailureReason,
} from '~/server/common/image-visibility';
import { findAbsentImages } from '~/server/services/article-absent-images';
import { rescanOwnImage } from '~/server/services/article.service';
import {
  effectiveScanFailureClass,
  ImageScanFailureClass,
  isStalledScanSpent,
  SCAN_NO_RESULT_REASON,
} from '~/server/services/image-scan-failure';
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
    items: page.map(({ id, scanJobs }) => ({
      id,
      scanFailure: scanFailureKind(scanJobs),
      scanReason: scanFailureReason(scanJobs),
    })),
    nextCursor: rows.length > limit ? page[page.length - 1].id : undefined,
    count,
  };
}

/** The owner-facing cause of a failed scan, from its stored failure; never the orchestrator's text. */
export function scanFailureReason(scanJobs: unknown): ScanFailureReason {
  if (hasPermanentScanFailure(scanJobs)) return 'unreadable';
  type Failure = { failureClass?: string; failureType?: string; reason?: string } | null;
  const { error, lastFailure, retryCount } = (scanJobs ?? {}) as {
    error?: Failure;
    lastFailure?: Failure;
    retryCount?: number;
  };
  const failure = error ?? lastFailure;
  if (!failure || typeof failure !== 'object') return 'unknown';
  if (failure.failureType === 'no-result' || failure.reason === SCAN_NO_RESULT_REASON)
    return 'no-result';
  // Until its one extra attempt is spent, a stalled scan keeps the generic copy.
  if (
    isStalledScanSpent({
      failureClass: failure.failureClass,
      priorFailureClass: error ? lastFailure?.failureClass : undefined,
      retryCount,
    })
  )
    return 'stalled';
  switch (effectiveScanFailureClass(failure.failureClass, failure.reason)) {
    case ImageScanFailureClass.Permanent:
      return 'unreadable';
    case ImageScanFailureClass.Transient:
      return 'temporary';
    default:
      return 'unknown';
  }
}

/** The owner's rescan of their own media whose scan failed. */
export const rescanOwnScanFailure = ({
  id,
  userId,
  absentImages = findAbsentImages,
}: {
  id: number;
  userId: number;
  absentImages?: typeof findAbsentImages;
}) =>
  rescanOwnImage({
    imageId: id,
    ownerId: userId,
    onlyIngestion: ImageIngestionStatus.Error,
    refusedMessage: "This upload can't be rescanned. Open its post to delete it.",
    name: 'owner-rescan-failed-scan',
    refuseAbsent: {
      message: "This upload didn't finish, so it can't be rescanned. Open its post to delete it.",
      absentImages,
    },
  });
