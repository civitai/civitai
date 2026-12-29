import { sql, type Kysely, type Transaction } from 'kysely';
import {
  closeYesNoItemRow,
  gradeKnightsVotes,
  IMAGE_PULL_FILING,
  IMAGE_PULL_REVIEW,
  isReportRowSql,
  mergeMeta,
  readWithoutJit,
  REPORT_REVIEW_SOURCE,
  YESNO_REPORTED,
} from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { ReportStatus } from '@civitai/db-schema/enums';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { goldForRank, PROGRESSION } from '../progression/config';
import { mirrorXp, type XpDelta, type XpMirror } from '../progression/legacy-exp';
import { ledgerOf, payOutVotes, settleItemVotes } from '../progression/progression';
import { standingOf } from '../progression/rating';
import { isFinalItem } from '../queue/item-state';
import { lockItemVoters } from '../queue/queue.service';
import { isRank } from '../ranks';
import { closeYesNoItem } from './close';
import { playableItems } from './items';
import { axisKey, CONTENT_CHECK_AXIS } from './keys';
import { isMinorReason, referenceClosing, reviewIdOf } from './rating-report';

/** How long each rank has to answer a content check before the moderators take the case. */
export const REVIEW_STAGE_HOURS = 24;

const OPEN_REPORT: ReportStatus[] = ['Pending', 'Processing'];

export type ReportCase = {
  image: 'servable' | 'unservable' | 'gone';
  review: { status: string; lapsed: boolean; minor: boolean } | null;
  /** Set once the moderators have the case; `report` is the main-app Report's status, null while it is not filed. */
  moderators: { imageGone: boolean; report: string | null } | null;
  /** Someone reported a possible minor and nobody has resolved it. */
  minorReported: boolean;
};

export type CaseStep = 'wait' | 'hand-over' | 'resume' | 'uphold' | 'dismiss' | 'drop';

export function decideReportCase({
  image,
  review,
  moderators,
  minorReported,
}: ReportCase): CaseStep {
  if (image === 'gone' || moderators?.imageGone) return 'drop';
  if (moderators) {
    if (moderators.report === 'Actioned') return 'uphold';
    if (moderators.report === 'Unactioned') return 'dismiss';
    return 'wait';
  }
  if (!review || (minorReported && !review.minor)) return 'hand-over';
  // The only consensus a content check closes on is "no".
  if (review.status === 'Consensus') return 'resume';
  if (review.status !== 'Open' || review.lapsed || image === 'unservable') return 'hand-over';
  return 'wait';
}

type CaseItem = {
  id: number;
  imageId: number;
  expiresAt: Date | null;
  meta: { reportPausedAt?: string; reportReason?: string; reportPullId?: number } | null;
};
type Review = { id: number; status: string; audience: string | null; appliedAt: Date | null };

/**
 * Moves every paused rating item on: to the moderators when its content check was confirmed, ran out of answers or time,
 * or cannot be served; back to rating when players answered "no" or the moderators dismissed the Report; and to its end once
 * they upheld it or the image is gone.
 * Also closes reference images left unanswered. Each case runs in its own transaction, and a failed one is retried.
 */
export async function advanceReportCases(
  db: Kysely<DB>,
  { now, limit = 500, mirror }: { now: Date; limit?: number; mirror?: XpMirror }
): Promise<{ advanced: number; failed: number }> {
  // Cases waiting on a moderator are left out, so a slow queue cannot fill the limit.
  const due = await db
    .selectFrom('KnightsQueueItem as i')
    .select('i.id')
    .where('i.status', '=', YESNO_REPORTED)
    .where('i.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('KnightsImagePull as pull')
            .leftJoin('Report as r', 'r.id', 'pull.reportId')
            .innerJoin('Image as img', 'img.id', 'pull.imageId')
            .select(sql<number>`1`.as('one'))
            .where(sql`"pull"."id"`, '=', sql`("i"."meta"->>'reportPullId')::int`)
            .where((w) =>
              w.or([
                w('pull.filing', '=', IMAGE_PULL_FILING.pending),
                w('r.status', 'in', OPEN_REPORT),
              ])
            )
        )
      )
    )
    .orderBy('i.id', 'asc')
    .limit(limit)
    .execute();

  const lapsedBefore = new Date(now.getTime() - REVIEW_STAGE_HOURS * 3_600_000);
  const references = await db
    .selectFrom('KnightsQueueItem as i')
    .select('i.id')
    .where('i.status', '=', 'Open')
    .where('i.audience', '=', 'players')
    .where('i.questionKey', '=', axisKey(CONTENT_CHECK_AXIS))
    .where('i.source', '=', REPORT_REVIEW_SOURCE)
    .where(sql`"i"."meta"->>'reportOf'`, 'is', null)
    .where('i.createdAt', '<=', utc(lapsedBefore))
    .orderBy('i.id', 'asc')
    .limit(limit)
    .execute();

  const result = { advanced: 0, failed: 0 };
  const run = async (itemId: number, step: (trx: Transaction<DB>) => Promise<XpDelta[] | null>) => {
    try {
      const xp = await db.transaction().execute(step);
      if (xp === null) return;
      result.advanced++;
      await mirrorXp(mirror, xp);
    } catch (error) {
      result.failed++;
      console.error('knights: could not advance a report case, it will be retried', {
        itemId,
        error,
      });
    }
  };
  for (const { id } of due) await run(id, (trx) => advanceCase(trx, id, lapsedBefore, now));
  for (const { id } of references) await run(id, (trx) => closeReference(trx, id, now));
  return result;
}

async function closeReference(trx: Transaction<DB>, itemId: number, now: Date) {
  const locked = await trx
    .selectFrom('KnightsQueueItem')
    .select(['status', 'meta'])
    .where('id', '=', itemId)
    .forUpdate()
    .executeTakeFirst();
  if (locked?.status !== 'Open') return null;
  await lockItemVoters(trx, itemId);
  return closeYesNoItem(trx, itemId, referenceClosing(locked.meta, null), now);
}

async function advanceCase(
  trx: Transaction<DB>,
  itemId: number,
  lapsedBefore: Date,
  now: Date
): Promise<XpDelta[] | null> {
  const item = (await trx
    .selectFrom('KnightsQueueItem')
    .select(['id', 'imageId', 'expiresAt', 'meta'])
    .where('id', '=', itemId)
    .where('status', '=', YESNO_REPORTED)
    .forUpdate()
    .skipLocked()
    .executeTakeFirst()) as CaseItem | undefined;
  if (!item) return null;
  const reason = item.meta?.reportReason ?? '';
  const review = await trx
    .selectFrom('KnightsQueueItem')
    .select(['id', 'status', 'audience', 'appliedAt', 'createdAt', 'escalatedAt'])
    .where('externalId', '=', reviewIdOf(item.id, reason))
    .forUpdate()
    .executeTakeFirst();

  const step = decideReportCase({
    image: await imageStateOf(trx, item.imageId, review),
    review: review
      ? {
          status: review.status,
          lapsed: (review.escalatedAt ?? review.createdAt) <= lapsedBefore,
          minor: isMinorReason(reason),
        }
      : null,
    moderators: await moderatorsOn(trx, item),
    minorReported: await hasMinorReport(trx, item.id),
  });
  if (step === 'wait') return null;
  if (step === 'hand-over') return handOver(trx, item, review, now);

  await lockItemVoters(trx, review ? [item.id, review.id] : [item.id]);
  const xp: XpDelta[] = [];
  if (review && !isFinalItem(review)) {
    if (step === 'uphold' || step === 'dismiss')
      await gradeKnightsVotes(trx, review.id, step === 'uphold' ? 'yes' : 'no');
    await closeYesNoItemRow(trx, review.id, CLOSE_REASON[step], now);
    xp.push(...(await settleItemVotes(trx, review.id, now)).xp);
  }
  const verdict = step === 'uphold' ? 'correct' : step === 'dismiss' ? 'failed' : 'inconclusive';
  xp.push(...(await gradeReports(trx, item.id, verdict, now)));
  await resolveCase(trx, item, now);

  if (step === 'uphold' || step === 'drop' || (await isSuperseded(trx, item))) {
    await closeYesNoItemRow(
      trx,
      item.id,
      step === 'uphold' || step === 'drop' ? CLOSE_REASON[step] : 'superseded',
      now
    );
    xp.push(...(await settleItemVotes(trx, item.id, now)).xp);
    return xp;
  }
  const pausedFor = now.getTime() - Date.parse(item.meta?.reportPausedAt ?? now.toISOString());
  await trx
    .updateTable('KnightsQueueItem')
    .set({
      status: 'Open',
      expiresAt: item.expiresAt && utc(new Date(item.expiresAt.getTime() + pausedFor)),
      meta: sql`"meta" - ARRAY['reportPausedAt', 'reportReason', 'reportPullId']`,
      updatedAt: utc(now),
    })
    .where('id', '=', item.id)
    .execute();
  return xp;
}

const CLOSE_REASON = {
  uphold: 'report-upheld',
  dismiss: 'report-dismissed',
  drop: 'unservable',
  resume: 'report-dismissed',
} as const;

async function imageStateOf(
  trx: Transaction<DB>,
  imageId: number,
  review: { id: number; status: string } | undefined
): Promise<ReportCase['image']> {
  const image = await trx
    .selectFrom('Image')
    .select('id')
    .where('id', '=', imageId)
    .executeTakeFirst();
  if (!image) return 'gone';
  if (review?.status !== 'Open') return 'servable';
  // Sweeps keep a pulled image's questions, but nobody is served them while the pull is open.
  const pulled = await trx
    .selectFrom('KnightsImagePull')
    .select('id')
    .where('imageId', '=', imageId)
    .where('resolvedAt', 'is', null)
    .executeTakeFirst();
  if (pulled) return 'unservable';
  const playable = await readWithoutJit(trx, (q) =>
    playableItems(q, { forSweeps: true })
      .select('i.id')
      .where('i.id', '=', review.id)
      .executeTakeFirst()
  );
  return playable ? 'servable' : 'unservable';
}

async function moderatorsOn(
  trx: Transaction<DB>,
  item: CaseItem
): Promise<ReportCase['moderators']> {
  if (item.meta?.reportPullId === undefined) return null;
  const pull = await trx
    .selectFrom('KnightsImagePull as pull')
    .leftJoin('Report as r', 'r.id', 'pull.reportId')
    .select(['pull.filing', 'pull.reportId', 'r.status'])
    .where('pull.id', '=', item.meta.reportPullId)
    .executeTakeFirst();
  if (!pull) return null;
  return {
    // Nobody can rule on a filed Report that no longer exists.
    imageGone:
      pull.filing === IMAGE_PULL_FILING.notNeeded ||
      (pull.reportId !== null && pull.status === null),
    report: pull.status,
  };
}

async function hasMinorReport(trx: Transaction<DB>, itemId: number): Promise<boolean> {
  const reports = await trx
    .selectFrom('KnightsQuestionReport')
    .select('reason')
    .where('itemId', '=', itemId)
    .where('counted', '=', true)
    .where('resolvedAt', 'is', null)
    .execute();
  return reports.some((report) => isMinorReason(report.reason));
}

/** Pulls the image and leaves the main-app Report to the tick's filing step. An image has one open pull, so another case's is shared while its Report is open. */
async function handOver(
  trx: Transaction<DB>,
  item: CaseItem,
  review: Review | undefined,
  now: Date
): Promise<XpDelta[] | null> {
  const open = await trx
    .selectFrom('KnightsImagePull as pull')
    .leftJoin('Report as r', 'r.id', 'pull.reportId')
    .select(['pull.id', 'pull.reportId', 'pull.reason', 'pull.filing', 'r.status'])
    .where('pull.imageId', '=', item.imageId)
    .where('pull.resolvedAt', 'is', null)
    .executeTakeFirst();
  // Filing a yes/no pull can hand it an old, closed Report, so it is filed before the case may share it.
  if (open?.filing === IMAGE_PULL_FILING.pending && open.reason !== IMAGE_PULL_REVIEW) return null;
  let pullId = open?.id;
  if (!open || (open.reportId !== null && !(open.status && OPEN_REPORT.includes(open.status)))) {
    if (open)
      await trx
        .updateTable('KnightsImagePull')
        .set({ resolvedAt: utc(now) })
        .where('id', '=', open.id)
        .execute();
    const inserted = await trx
      .insertInto('KnightsImagePull')
      .values({
        imageId: item.imageId,
        itemId: item.id,
        reason: IMAGE_PULL_REVIEW,
        createdAt: utc(now),
      })
      .onConflict((oc) => oc.column('imageId').where('resolvedAt', 'is', null).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) return null;
    pullId = inserted.id;
  }
  if (review?.status === 'Open')
    await trx
      .updateTable('KnightsQueueItem')
      .set({ status: YESNO_REPORTED, updatedAt: utc(now) })
      .where('id', '=', review.id)
      .execute();
  await trx
    .updateTable('KnightsQueueItem')
    .set({ meta: mergeMeta({ reportPullId: pullId }), updatedAt: utc(now) })
    .where('id', '=', item.id)
    .execute();
  return [];
}

async function resolveCase(trx: Transaction<DB>, item: CaseItem, now: Date) {
  await trx
    .updateTable('KnightsQuestionReport')
    .set({ resolvedAt: utc(now) })
    .where('itemId', '=', item.id)
    .where('resolvedAt', 'is', null)
    .execute();
  await trx
    .updateTable('KnightsImagePull')
    .set({ resolvedAt: utc(now) })
    .where('itemId', '=', item.id)
    .where('reason', '=', IMAGE_PULL_REVIEW)
    .where('resolvedAt', 'is', null)
    .execute();
}

async function isSuperseded(trx: Transaction<DB>, item: CaseItem): Promise<boolean> {
  const other = await trx
    .selectFrom('KnightsQueueItem')
    .select('id')
    .where('imageId', '=', item.imageId)
    .where('questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
    .where('id', '<>', item.id)
    .where('status', 'in', ['Open', 'Inquisitor', 'Ruling'])
    .executeTakeFirst();
  return !!other;
}

/**
 * Grades and pays the item's reports. A correct one is worth what a correct vote at the player's rank is, vote XP included,
 * outside the daily gold cap; a wrong one costs accuracy only. The caller holds the item and the players' rows.
 */
async function gradeReports(
  trx: Transaction<DB>,
  itemId: number,
  verdict: 'correct' | 'failed' | 'inconclusive',
  now: Date
): Promise<XpDelta[]> {
  const rows = await trx
    .selectFrom('KnightsVote')
    .select(['itemId', 'playerId', 'createdAt'])
    .where('itemId', '=', itemId)
    .where('settledAt', 'is', null)
    .where(isReportRowSql)
    .orderBy('playerId', 'asc')
    .forUpdate()
    .execute();
  if (rows.length === 0) return [];
  const uncounted = new Set(
    (
      await trx
        .selectFrom('KnightsQuestionReport')
        .select('playerId')
        .where('itemId', '=', itemId)
        .where('counted', '=', false)
        .execute()
    ).map((report) => report.playerId)
  );

  const voteXp: XpDelta[] = [];
  const graded = [];
  for (const row of rows) {
    const own = uncounted.has(row.playerId) ? 'inconclusive' : verdict;
    const { gold, xp } = own === 'correct' ? await creditReport(trx, row) : { gold: 0, xp: 0 };
    if (xp > 0) voteXp.push({ playerId: row.playerId, xp });
    await trx
      .updateTable('KnightsVote')
      .set({ verdict: own, gold, xp })
      .where('itemId', '=', itemId)
      .where('playerId', '=', row.playerId)
      .execute();
    graded.push({ ...row, verdict: own, gold });
  }
  return [...voteXp, ...(await payOutVotes(trx, graded, now)).xp];
}

/** What casting a vote would have given the player; nothing when their career was reset since. */
async function creditReport(
  trx: Transaction<DB>,
  { playerId, createdAt }: { playerId: number; createdAt: Date }
): Promise<{ gold: number; xp: number }> {
  const player = await trx
    .selectFrom('NewOrderPlayer')
    .select(['rankType', 'startAt'])
    .where('userId', '=', playerId)
    .executeTakeFirst();
  if (!player || !isRank(player.rankType) || createdAt < player.startAt) return { gold: 0, xp: 0 };
  const { belowBar } = standingOf(player.rankType, await ledgerOf(trx, playerId));
  const gold = goldForRank(player.rankType, belowBar);
  await trx
    .updateTable('NewOrderPlayer')
    .set({
      exp: sql<number>`"exp" + ${PROGRESSION.voteXp}`,
      goldPending: sql<number>`"goldPending" + ${gold}`,
    })
    .where('userId', '=', playerId)
    .execute();
  return { gold, xp: PROGRESSION.voteXp };
}
