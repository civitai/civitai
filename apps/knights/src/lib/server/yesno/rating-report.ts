import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely';
import {
  IMAGE_PULL_REVIEW,
  mergeMeta,
  readWithoutJit,
  REFERENCE_SOURCE,
  REFERENCE_STATUS,
  REPORT_REVIEW_SOURCE,
  YESNO_REPORTED,
} from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_MINOR_REASONS, KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { BLOCKED_ANSWER, type BlockReason } from '$lib/block-reasons';
import { reportNote } from '$lib/report-reasons';
import { dayStart, utcDay } from '../daily/days';
import { hiddenItemId } from '../hidden/hidden.service';
import { yesNoServableImage } from '../image-gate';
import { ensureMonthPartition, staffedRanks } from '../queue/queue.service';
import { canVote, nextStaffedRank, stagesWorkedBy } from '../queue/ranks';
import { votesNeededAt } from '../queue/stage-rules';
import { insertReportRow, lockPlayerVoting } from '../queue/vote-record';
import type { Rank } from '../ranks';
import { axisKey, CONTENT_CHECK_AXIS, YESNO_AUDIENCE } from './keys';
import type { Closing } from './close';
import { votesNotCounted } from './report';

export type RatingReportSettings = { dailyCap: number; threshold: number };

/** `ignored`: nothing was stored, because the item settled, the player already judged it, or it is theirs. */
export type RatingReportOutcome =
  | { status: 'limited' }
  | { status: 'ignored' }
  | { status: 'recorded'; paused: boolean };

export const isMinorReason = (reason: string): boolean =>
  (KNIGHTS_MINOR_REASONS as readonly string[]).includes(reason);

/** What reviewers are asked for each reason. Never says the image was reported. */
const REVIEW_PROMPTS: Record<BlockReason, string> = {
  InappropriateMinors: 'Does this image show someone who looks under 18 in an inappropriate way?',
  RealisticMinors: 'Does this image show someone who looks under 18 in a realistic style?',
  DepictsRealPerson: 'Does this image show a real, recognizable person?',
  Bestiality: 'Does this image show sexual content with an animal?',
  Other: 'Does this image show content that is not allowed on Civitai?',
};

/** Reference images whose answer a moderator gave. */
const MOD_CONFIRMED: string[] = [REFERENCE_SOURCE.core, REFERENCE_SOURCE.inquisitor];

export const judgesReports = (rank: string) => stagesWorkedBy(rank).includes('Templar');

/** The rating item a content check decides, or null for a reference image mixed in with them. */
export function reportedItemOf(meta: unknown): number | null {
  const itemId = (meta as { reportOf?: unknown } | null)?.reportOf;
  return typeof itemId === 'number' ? itemId : null;
}

/** Allowed images can truly show these, so a reference image has no known answer to them. */
const NO_KNOWN_ANSWER: readonly BlockReason[] = ['RealisticMinors', 'DepictsRealPerson'];

/** How a reference image closes, whatever the players answered: against "no", or with nobody graded. */
export function referenceClosing(meta: unknown, by: number | null): Closing {
  const reason = (meta as { reason?: BlockReason } | null)?.reason;
  return reason && NO_KNOWN_ANSWER.includes(reason)
    ? { kind: 'none', reason: 'no-consensus' }
    : { kind: 'consensus', value: 'no', by };
}

/** Leaves out images the player reported themselves. Expects `KnightsQueueItem as i`. */
export const notReporterOf =
  (userId: number) => (eb: ExpressionBuilder<DB & { i: DB['KnightsQueueItem'] }, 'i'>) =>
    eb.not(
      eb.exists(
        eb
          .selectFrom('KnightsQuestionReport as own')
          .select(sql<number>`1`.as('one'))
          .where('own.playerId', '=', userId)
          .whereRef('own.imageId', '=', 'i.imageId')
          .where('own.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      )
    );

/** One review per item and reason, for good: the unique `externalId` is what makes a second one impossible. */
export const reviewIdOf = (itemId: number, reason: string) => `knights-report:${itemId}:${reason}`;

/** Reports the player made since midnight UTC, skill checks included, so what is left tells no kind apart. */
export async function reportsToday(db: Kysely<DB>, playerId: number, now: Date): Promise<number> {
  const { n } = await db
    .selectFrom('KnightsQuestionReport')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('playerId', '=', playerId)
    .where('questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
    .where('createdAt', '>=', utc(dayStart(utcDay(now))))
    .executeTakeFirstOrThrow();
  return n;
}

/**
 * Stores a player's report of a rating image in place of their rating. One counted report of a possible minor, or
 * `threshold` of any reason, pauses the item and opens a review for Templars and Paladins. A skill check's report is
 * stored and answered alike but judges nothing, except that a possible minor on a check only players rated goes to the
 * moderators. Locks as a vote does: the player, then the item.
 */
export async function recordRatingReport(
  db: Kysely<DB>,
  input: {
    playerId: number;
    ref: { kind: 'queue' | 'hidden'; id: number };
    reason: BlockReason;
    note?: string | null;
    now: Date;
  },
  { dailyCap, threshold }: RatingReportSettings
): Promise<RatingReportOutcome> {
  const note = reportNote(input.note);
  if (note === false) return { status: 'ignored' };
  await ensureMonthPartition(db, {
    year: input.now.getUTCFullYear(),
    month: input.now.getUTCMonth() + 1,
  });
  return db.transaction().execute(async (trx): Promise<RatingReportOutcome> => {
    await lockPlayerVoting(trx, input.playerId);
    if ((await reportsToday(trx, input.playerId, input.now)) >= dailyCap)
      return { status: 'limited' };

    const store = (row: { itemId: number; imageId: number; counted: boolean }) =>
      trx
        .insertInto('KnightsQuestionReport')
        .values({
          ...row,
          playerId: input.playerId,
          reason: input.reason,
          note,
          questionKey: KNIGHTS_NSFW_LEVEL_QUESTION,
          createdAt: utc(input.now),
        })
        .onConflict((oc) => oc.columns(['playerId', 'itemId']).doNothing())
        .executeTakeFirst()
        .then((stored) => Number(stored.numInsertedOrUpdatedRows ?? 0) > 0);

    if (input.ref.kind === 'hidden') {
      const check = await trx
        .selectFrom('KnightsReferenceImage')
        .select(['imageId', 'source'])
        .where('id', '=', input.ref.id)
        .executeTakeFirst();
      if (!check) return { status: 'ignored' };
      const itemId = hiddenItemId(input.ref.id);
      const stored = await store({ itemId, imageId: check.imageId, counted: false });
      if (
        isMinorReason(input.reason) &&
        (stored || !(await wasPulled(trx, itemId))) &&
        !MOD_CONFIRMED.includes(check.source) &&
        !(await votesNotCounted(trx, input.playerId))
      )
        await trx
          .insertInto('KnightsImagePull')
          .values({
            imageId: check.imageId,
            itemId,
            reason: IMAGE_PULL_REVIEW,
            createdAt: utc(input.now),
          })
          .onConflict((oc) => oc.column('imageId').where('resolvedAt', 'is', null).doNothing())
          .execute();
      return { status: 'recorded', paused: false };
    }

    const item = await trx
      .selectFrom('KnightsQueueItem')
      .select(['id', 'status', 'questionKey', 'imageId', 'minRank'])
      .where('id', '=', input.ref.id)
      .where('questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      .forUpdate()
      .executeTakeFirst();
    if (!item || (item.status !== 'Open' && item.status !== YESNO_REPORTED))
      return { status: 'ignored' };
    if (!(await mayJudge(trx, input.playerId, item))) return { status: 'ignored' };

    const counted = !(await votesNotCounted(trx, input.playerId));
    if (!(await store({ itemId: item.id, imageId: item.imageId, counted })))
      return { status: 'ignored' };
    await insertReportRow(trx, { ...item, ...input, itemId: item.id, stage: item.minRank });
    if (item.status !== 'Open') return { status: 'recorded', paused: false };
    return {
      status: 'recorded',
      paused: counted && (await startReview(trx, item, threshold, input.now)),
    };
  });
}

/** A repeat report is not stored, so the daily cap misses it: it must not reopen a check the moderators already have or ruled on. */
async function wasPulled(trx: Transaction<DB>, itemId: number): Promise<boolean> {
  const pull = await trx
    .selectFrom('KnightsImagePull')
    .select('id')
    .where('itemId', '=', itemId)
    .where('reason', '=', IMAGE_PULL_REVIEW)
    .limit(1)
    .executeTakeFirst();
  return !!pull;
}

/** Judges ratings at any stage (the item may have moved up since it was served), did not upload the image, and has not judged it. */
async function mayJudge(
  trx: Transaction<DB>,
  playerId: number,
  item: { imageId: number; questionKey: string }
): Promise<boolean> {
  const player = await trx
    .selectFrom('NewOrderPlayer')
    .select('rankType')
    .where('userId', '=', playerId)
    .executeTakeFirst();
  if (!player || !canVote(player.rankType, 'Knight')) return false;
  const barred = await trx
    .selectFrom('Image')
    .select('id')
    .where('id', '=', item.imageId)
    .where((eb) =>
      eb.or([
        eb('userId', '=', playerId),
        eb.exists(
          eb
            .selectFrom('KnightsVote as v')
            .select(sql<number>`1`.as('one'))
            .where('v.playerId', '=', playerId)
            .where('v.imageId', '=', item.imageId)
            .where('v.questionKey', '=', item.questionKey)
        ),
      ])
    )
    .executeTakeFirst();
  return !barred;
}

/** Pauses the item once its counted, unresolved reports are enough. A reason players were already asked about does not count again. */
async function startReview(
  trx: Transaction<DB>,
  item: { id: number; imageId: number; minRank: string },
  threshold: number,
  now: Date
): Promise<boolean> {
  const reported = await trx
    .selectFrom('KnightsQuestionReport')
    .select('reason')
    .where('itemId', '=', item.id)
    .where('counted', '=', true)
    .where('resolvedAt', 'is', null)
    .orderBy('createdAt', 'asc')
    .orderBy('id', 'asc')
    .execute();
  const asked = await trx
    .selectFrom('KnightsQueueItem')
    .select('externalId')
    .where(
      'externalId',
      'in',
      reported.map(({ reason }) => reviewIdOf(item.id, reason))
    )
    .execute();
  const askedIds = new Set(asked.map((review) => review.externalId));
  const reports = reported.filter(({ reason }) => !askedIds.has(reviewIdOf(item.id, reason)));
  const minor = reports.find((report) => isMinorReason(report.reason));
  if (reports.length === 0 || (!minor && reports.length < threshold)) return false;
  const reason = (minor ?? reports[0]).reason as BlockReason;

  const staffed = await staffedRanks(trx, now);
  const first: Rank = item.minRank === 'Knight' ? 'Templar' : 'Paladin';
  const stage = staffed.has(first) ? first : nextStaffedRank(first, staffed);
  const reviewed = stage !== null && stage !== 'Inquisitor';
  const question = {
    questionKey: axisKey(CONTENT_CHECK_AXIS),
    source: REPORT_REVIEW_SOURCE,
    audience: YESNO_AUDIENCE.players,
    prompt: REVIEW_PROMPTS[reason],
    minRank: reviewed ? stage : 'Paladin',
    votesNeeded: votesNeededAt(reviewed ? stage : 'Paladin'),
    priority: 0,
    createdAt: utc(now),
    updatedAt: utc(now),
  };
  const review = await trx
    .insertInto('KnightsQueueItem')
    .values({
      ...question,
      imageId: item.imageId,
      externalId: reviewIdOf(item.id, reason),
      // With no rank to ask, it is past the players from the start: the tick hands it to the moderators.
      status: reviewed ? 'Open' : YESNO_REPORTED,
      meta: JSON.stringify({ reportOf: item.id, reason }),
    })
    .onConflict((oc) => oc.column('externalId').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!review) return false;

  await trx
    .updateTable('KnightsQueueItem')
    .set({
      status: YESNO_REPORTED,
      meta: mergeMeta({ reportPausedAt: now.toISOString(), reportReason: reason }),
      updatedAt: utc(now),
    })
    .where('id', '=', item.id)
    .execute();
  if (!reviewed) return true;

  const decoy = await readWithoutJit(trx, (q) =>
    q
      .selectFrom('KnightsReferenceImage as r')
      .innerJoin('Image as img', 'img.id', 'r.imageId')
      .innerJoin('Post as p', 'p.id', 'img.postId')
      .select('r.imageId')
      .where('r.status', '=', REFERENCE_STATUS.active)
      .where('r.source', 'in', MOD_CONFIRMED)
      .where('r.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      .where('r.answer', '<>', BLOCKED_ANSWER)
      .where('r.imageId', '<>', item.imageId)
      .where(yesNoServableImage)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('KnightsQueueItem as o')
              .select(sql<number>`1`.as('one'))
              .whereRef('o.imageId', '=', 'r.imageId')
              .where('o.source', '=', REPORT_REVIEW_SOURCE)
              .where('o.status', '=', 'Open')
          )
        )
      )
      .orderBy(sql`random()`)
      .limit(1)
      .executeTakeFirst()
  );
  if (decoy) {
    await trx
      .insertInto('KnightsQueueItem')
      .values({
        ...question,
        imageId: decoy.imageId,
        externalId: `${reviewIdOf(item.id, reason)}:decoy`,
        meta: JSON.stringify({ reason }),
      })
      .onConflict((oc) => oc.column('externalId').doNothing())
      .execute();
  }
  return true;
}
