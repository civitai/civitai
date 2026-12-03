import { sql, type Kysely } from 'kysely';
import { closeItems, readWithoutJit, servableImage } from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import {
  KNIGHTS_NSFW_LEVEL_QUESTION,
  KNIGHTS_VOTE_NSFW_LEVEL_REASON,
  type KnightsSourcesConfig,
} from '@civitai/shared/new-order';
import { NsfwLevel } from '~/server/common/enums';
import {
  enqueueKnightsItems,
  type EnqueueOptions,
  type EnqueueOutcome,
} from '~/server/services/knights/enqueue.service';
import { chunkIds } from '~/utils/array-helpers';

/**
 * Images hidden only because their base model restricts mature images (`Image.modelRestricted`), asked about at
 * priority 0, which the Knights feed serves before priorities 1-3. A below-R consensus unhides the image.
 */
export const KNIGHTS_SOURCE_RESTRICTED_REVIEW = 'restricted-review';
/** `reason` of a restricted-review item the close mode closed; the selector offers its image again. */
export const RESTRICTED_REVIEW_CLOSED_REASON = 'restricted-review-closed';

const PRIORITY = 0;
/** Arrivals from a flag (a resource write, a version merge, the hourly reconcile) queue at most this many per call. */
export const RESTRICTED_REVIEW_FLAG_ARRIVALS = 100;
const IMAGE_ID_PAGE = 1000;

/** Arrivals: a live post, a still image, never an image that already had an item. */
const ARRIVAL_OPTIONS: EnqueueOptions = {
  servableOnly: true,
  requirePublished: true,
  stillImagesOnly: true,
  oncePerImage: true,
};
/**
 * The backlog leaves `oncePerImage` off: it would match an item the close mode closed, and the selector already
 * leaves out every image with any other item.
 */
const BACKLOG_OPTIONS: EnqueueOptions = {
  servableOnly: true,
  requirePublished: true,
  stillImagesOnly: true,
};

/**
 * The restricted images Knights may review at `level`, newest first: restricted, unlocked, Scanned, servable to
 * players (published post, no hold or block: `servableImage`), and never asked about on the rating question, except
 * an item the close mode closed. Scoped to `imageIds` or `postIds` when given; otherwise the whole backlog, read a
 * page of ids at a time (`backlogCandidates`).
 */
export async function restrictedReviewCandidates(
  db: Kysely<DB>,
  {
    level,
    limit,
    imageIds,
    postIds,
  }: { level: number; limit: number; imageIds?: number[]; postIds?: number[] }
): Promise<number[]> {
  if (imageIds === undefined && postIds === undefined) return backlogCandidates(db, level, limit);
  if (imageIds?.length === 0 || postIds?.length === 0) return [];
  const rows = await readWithoutJit(db, (trx) =>
    trx
      .selectFrom('Image as img')
      .innerJoin('Post as p', 'p.id', 'img.postId')
      .select('img.id')
      .where('img.modelRestricted', '=', true)
      .where('img.nsfwLevel', '=', level)
      .where('img.nsfwLevelLocked', '=', false)
      .where('img.ingestion', '=', 'Scanned')
      .where(servableImage)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('KnightsQueueItem as q')
              .select(sql<number>`1`.as('one'))
              .whereRef('q.imageId', '=', 'img.id')
              .where('q.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
              .where((q) =>
                q.or([
                  q('q.status', '!=', 'Closed'),
                  q('q.reason', 'is distinct from', RESTRICTED_REVIEW_CLOSED_REASON),
                ])
              )
          )
        )
      )
      .$if(imageIds !== undefined, (q) => q.where('img.id', 'in', imageIds!))
      .$if(postIds !== undefined, (q) => q.where('img.postId', 'in', postIds!))
      .orderBy('img.id', 'desc')
      .limit(limit)
      .execute()
  );
  return rows.map((row) => row.id);
}

/**
 * The backlog: restricted, unlocked ids at `level` read newest first from the restricted-image index, a page at a
 * time, each page then scoped through the selector. Never run the selector unscoped: its filters let the planner
 * combine the restricted index with whole-table indexes.
 */
async function backlogCandidates(db: Kysely<DB>, level: number, limit: number): Promise<number[]> {
  const found: number[] = [];
  let before: number | undefined;
  while (found.length < limit) {
    const page = await readWithoutJit(db, (trx) =>
      trx
        .selectFrom('Image')
        .select('id')
        .where('modelRestricted', '=', true)
        .where('nsfwLevel', '=', level)
        .where('nsfwLevelLocked', '=', false)
        .$if(before !== undefined, (q) => q.where('id', '<', before!))
        .orderBy('id', 'desc')
        .limit(IMAGE_ID_PAGE)
        .execute()
    );
    if (page.length === 0) break;
    const ids = page.map((row) => row.id);
    found.push(
      ...(await restrictedReviewCandidates(db, {
        level,
        limit: limit - found.length,
        imageIds: ids,
      }))
    );
    if (page.length < IMAGE_ID_PAGE) break;
    before = ids[ids.length - 1];
  }
  return found;
}

function enqueueAtPriorityZero(
  db: Kysely<DB>,
  imageIds: number[],
  now: Date,
  options: EnqueueOptions
): Promise<EnqueueOutcome[]> {
  if (imageIds.length === 0) return Promise.resolve([]);
  return enqueueKnightsItems(
    db,
    {
      source: KNIGHTS_SOURCE_RESTRICTED_REVIEW,
      questionKey: KNIGHTS_NSFW_LEVEL_QUESTION,
      items: imageIds.map((imageId) => ({ imageId, priority: PRIORITY })),
    },
    now,
    options
  );
}

/**
 * Queues the R images among `imageIds` (newest first, at most `limit`) or on `postIds` that the selector takes, at
 * priority 0. No sample rate or intake cap applies; the caller checks the sources switch. Returns how many it queued.
 */
export async function enqueueRestrictedReviewArrivals(
  db: Kysely<DB>,
  {
    imageIds,
    postIds,
    now,
    limit,
  }: { imageIds?: number[]; postIds?: number[]; now: Date; limit: number }
): Promise<number> {
  const pages = imageIds
    ? chunkIds(
        [...new Set(imageIds)].sort((a, b) => b - a),
        IMAGE_ID_PAGE
      ).map((ids) => ({ imageIds: ids }))
    : [{ postIds }];
  let left = limit;
  let enqueued = 0;
  for (const page of pages) {
    if (left <= 0) break;
    const ids = await restrictedReviewCandidates(db, { level: NsfwLevel.R, limit: left, ...page });
    left -= ids.length;
    const outcomes = await enqueueAtPriorityZero(db, ids, now, ARRIVAL_OPTIONS);
    enqueued += outcomes.filter((o) => o.outcome === 'enqueued').length;
  }
  return enqueued;
}

export type RestrictedReviewBacklogResult = {
  selected: number;
  enqueued: number;
  duplicate: number;
  refused: Record<string, number>;
};

/** The backlog mode: the newest `limit` candidates at `level`, queued at priority 0, or only counted on a dry run. */
export async function queueRestrictedReviewBacklog(
  db: Kysely<DB>,
  { level, limit, dryRun, now }: { level: number; limit: number; dryRun: boolean; now: Date }
): Promise<RestrictedReviewBacklogResult> {
  const ids = await restrictedReviewCandidates(db, { level, limit });
  const result: RestrictedReviewBacklogResult = {
    selected: ids.length,
    enqueued: 0,
    duplicate: 0,
    refused: {},
  };
  if (dryRun) return result;
  for (const outcome of await enqueueAtPriorityZero(db, ids, now, BACKLOG_OPTIONS)) {
    if (outcome.outcome === 'enqueued') result.enqueued++;
    else if (outcome.outcome === 'duplicate') result.duplicate++;
    else result.refused[outcome.reason] = (result.refused[outcome.reason] ?? 0) + 1;
  }
  return result;
}

export type RestrictedReviewDripResult =
  | { skipped: 'unreadable' | 'off' | 'no-drip' }
  | ({ open: number } & RestrictedReviewBacklogResult);

/**
 * The backlog's hourly slice: tops the open restricted-review items up to `restrictedReviewDrip` with the newest R
 * candidates, so players are never handed more than that many at once (priority 0 takes every pick while any is open).
 * Nothing runs while the sources switch is off or unread, or with no drip set.
 */
export async function runRestrictedReviewDrip(
  db: Kysely<DB>,
  { config, now }: { config: KnightsSourcesConfig | null; now: Date }
): Promise<RestrictedReviewDripResult> {
  if (!config) return { skipped: 'unreadable' };
  if (!config.enabled) return { skipped: 'off' };
  const drip = config.restrictedReviewDrip ?? 0;
  if (drip <= 0) return { skipped: 'no-drip' };
  const row = await db
    .selectFrom('KnightsQueueItem')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('source', '=', KNIGHTS_SOURCE_RESTRICTED_REVIEW)
    .where('status', '=', 'Open')
    .executeTakeFirst();
  const open = Number(row?.n ?? 0);
  const room = drip - open;
  if (room <= 0) return { open, selected: 0, enqueued: 0, duplicate: 0, refused: {} };
  return {
    open,
    ...(await queueRestrictedReviewBacklog(db, {
      level: NsfwLevel.R,
      limit: room,
      dryRun: false,
      now,
    })),
  };
}

export type CloseRestrictedReviewResult = {
  open: number;
  resolvedUnapplied: number;
  inquisitor: number;
  closed: number;
};

/**
 * The brake: every restricted-review item not yet final (Open, Resolved but not written back, at the Inquisitors)
 * goes straight to Closed with `RESTRICTED_REVIEW_CLOSED_REASON`, its pending votes set aside. Not by expiring
 * them: the Knights tick escalates or re-rates an expired item. An Inquisitor item a moderator has claimed (`Ruling`)
 * is left to the moderator.
 */
export async function closeRestrictedReview(
  db: Kysely<DB>,
  { dryRun, now }: { dryRun: boolean; now: Date }
): Promise<CloseRestrictedReviewResult> {
  const select = (trx: Kysely<DB>) =>
    trx
      .selectFrom('KnightsQueueItem')
      .select(['id', 'status'])
      .where('source', '=', KNIGHTS_SOURCE_RESTRICTED_REVIEW)
      .where((eb) =>
        eb.or([
          eb('status', 'in', ['Open', 'Inquisitor']),
          eb.and([eb('status', '=', 'Resolved'), eb('appliedAt', 'is', null)]),
        ])
      );
  const count = (items: { status: string }[], closed: number): CloseRestrictedReviewResult => ({
    open: items.filter((i) => i.status === 'Open').length,
    resolvedUnapplied: items.filter((i) => i.status === 'Resolved').length,
    inquisitor: items.filter((i) => i.status === 'Inquisitor').length,
    closed,
  });

  if (dryRun) return count(await select(db).execute(), 0);
  return db.transaction().execute(async (trx) => {
    // Locked, so a vote landing meanwhile cannot settle an item this then closes. A write-back already in flight can
    // still write its level: switch the sources off first.
    const items = await select(trx).forUpdate().execute();
    const ids = items.map((i) => i.id);
    if (ids.length > 0) await closeItems(trx, ids, now, RESTRICTED_REVIEW_CLOSED_REASON);
    return count(items, ids.length);
  });
}

export type RevertedLift = { imageId: number; from: number; to: number };
export type RevertResult = {
  reverted: RevertedLift[];
  wouldRevert: RevertedLift[];
  skipped: { imageId: number; reason: string }[];
};

/**
 * Undoes Knights lifts logged in `[since, until]`: each image's latest `setNsfwLevelKono` row with `lifted`, kept
 * only while the image is still at that row's `to` under the Knights lock, gets `rerate(imageId, from)`, one image at
 * a time so a refused one does not stop the rest. An image a moderator re-rated since is skipped.
 */
export async function revertRestrictedReviewLifts(
  db: Kysely<DB>,
  {
    since,
    until,
    imageIds,
    dryRun,
  }: { since: Date; until?: Date; imageIds?: number[]; dryRun: boolean },
  rerate: (imageId: number, nsfwLevel: number) => Promise<unknown>
): Promise<RevertResult> {
  const result: RevertResult = { reverted: [], wouldRevert: [], skipped: [] };
  if (imageIds?.length === 0) return result;

  const lifts = await db
    .selectFrom('ModActivity')
    .distinctOn('entityId')
    .select([
      'entityId',
      sql<string>`details ->> 'from'`.as('from'),
      sql<string>`details ->> 'to'`.as('to'),
    ])
    .where('activity', '=', 'setNsfwLevelKono')
    .where('entityType', '=', 'image')
    .where(sql<boolean>`details ->> 'lifted' = 'true'`)
    .where('createdAt', '>=', utc(since))
    .$if(until !== undefined, (q) => q.where('createdAt', '<=', utc(until!)))
    .$if(imageIds !== undefined, (q) => q.where('entityId', 'in', imageIds!))
    .orderBy('entityId')
    .orderBy('createdAt', 'desc')
    .orderBy('id', 'desc')
    .execute();
  const lifted = lifts.flatMap(({ entityId, from, to }) =>
    entityId === null ? [] : [{ imageId: entityId, from: Number(from), to: Number(to) }]
  );
  if (lifted.length === 0) return result;

  const images = new Map(
    (
      await db
        .selectFrom('Image')
        .select([
          'id',
          'nsfwLevel',
          'nsfwLevelLocked',
          sql<string | null>`metadata ->> 'nsfwLevelReason'`.as('reason'),
        ])
        .where(
          'id',
          'in',
          lifted.map((l) => l.imageId)
        )
        .execute()
    ).map((image) => [image.id, image])
  );

  for (const lift of lifted) {
    const image = images.get(lift.imageId);
    const skip = (reason: string) => result.skipped.push({ imageId: lift.imageId, reason });
    if (!image) skip('image-gone');
    else if (image.nsfwLevel !== lift.to) skip('level-changed');
    else if (!image.nsfwLevelLocked || image.reason !== KNIGHTS_VOTE_NSFW_LEVEL_REASON)
      skip('not-knights-locked');
    else if (dryRun) result.wouldRevert.push(lift);
    else {
      try {
        await rerate(lift.imageId, lift.from);
        result.reverted.push(lift);
      } catch (error) {
        skip((error as Error).message);
      }
    }
  }
  return result;
}
