import { sql, type ExpressionBuilder, type Kysely, type SqlBool, type Transaction } from 'kysely';
import { utc } from '@civitai/db/kysely';
import { YESNO_REPORTED } from '@civitai/db/knights';
import type { DB } from '@civitai/db-schema/kysely';
import {
  asksBlockReason,
  BLOCKED_ANSWER,
  blockReasonProblem,
  type BlockReason,
} from '../../block-reasons';
import { recordVoteDay } from '../daily/daily.service';
import { heldSql } from '../conversion/held';
import { metrics, type VoteKind } from '../metrics';
import { goldForRank, PROGRESSION } from '../progression/config';
import { ledgerOf } from '../progression/progression';
import { standingOf } from '../progression/rating';
import { isRank } from '../ranks';
import { SMITES } from '../smites/config';
import { activeSmiteCount } from '../smites/smites.service';
import { KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { KNIGHTS_TAG_GROUPS } from '../knights-tag-groups';
import { canVote } from './ranks';
import { levelForExp, voteWeight } from './resolution';
import { paceLimits, overLimit, type VoteLimits } from './vote-rate';

/** First key of the per-player advisory lock that serialises a player's votes. */
const VOTE_PACING_LOCK_NAMESPACE = 7_301;

/** Held to the end of the transaction; taking it again in the same transaction is free. */
export async function lockPlayerVoting(trx: Transaction<DB>, userId: number): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(${VOTE_PACING_LOCK_NAMESPACE}, ${userId})`.execute(trx);
}

/** The ledger rows of queue votes and of hidden checks are written here and nowhere else, so they cannot drift apart. */
export type VoteRejection =
  | 'no-player'
  | 'not-eligible'
  | 'bad-answer'
  | 'bad-block-reason'
  | 'already-voted'
  | 'own-image'
  | 'no-weight'
  | 'reset-pending';

export type VoteSubject = {
  /** A queue item's id; a hidden check is the negative of its reference image's id. */
  itemId: number;
  questionKey: string;
  imageId: number;
  /** The rank the subject asks for. */
  stage: string;
  options: { value: string }[];
  /** Checks are never labelled: labels come from consensus only. */
  labelled?: boolean;
  /**
   * Set when the caller already enforces its own one-judgment rule. A yes/no axis holds several questions per image, told
   * apart by their prompt, so (image, question key) is not the unit there.
   */
  ownJudgmentRule?: boolean;
  /**
   * Set for a skill check under `skillCheckServeJudged`: the player may already have judged its image, and may answer the
   * check itself again when every earlier answer is from before this time.
   */
  repeatAfter?: Date;
};

export type InsertedVote = {
  status: 'inserted';
  player: { rankType: string; startAt: Date; level: number };
  gold: number;
  /** What the vote was stored with: 0 for a held player's. */
  weight: number;
};

/** Only yes/no questions bring their own one-judgment rule. */
const voteKind = (subject: VoteSubject): VoteKind =>
  subject.itemId < 0 ? 'hidden_check' : subject.ownJudgmentRule ? 'yesno' : 'rating';

/**
 * Validates a player's answer and writes the pending ledger row. Credit follows with `creditVote`.
 *
 * A player judges an image once per question key, across items, stages and re-queues: a second row is refused as
 * `already-voted`, unless `repeatAfter` allows it. The check runs under the player's advisory lock, because the partitioned
 * ledger cannot carry a unique key on (player, image, question) (a unique index must include the partition column `createdAt`).
 */
export async function insertVote(
  trx: Transaction<DB>,
  input: {
    userId: number;
    answer: string;
    /** Why the voter blocked the image: required with Blocked on the rating question, refused with anything else. */
    blockReason?: string | null;
    now: Date;
    lockPlayer?: boolean;
  },
  subject: VoteSubject
): Promise<{ status: 'rejected'; reason: VoteRejection } | InsertedVote> {
  const rejected = (reason: VoteRejection) => ({ status: 'rejected' as const, reason });

  await lockPlayerVoting(trx, input.userId);
  let query = trx
    .selectFrom('NewOrderPlayer as p')
    .select(['p.rankType', 'p.exp', 'p.startAt', heldSql('p.userId').as('held')])
    .where('p.userId', '=', input.userId);
  if (input.lockPlayer) query = query.forUpdate();
  const player = await query.executeTakeFirst();
  if (!player) return rejected('no-player');
  if (!isRank(player.rankType) || !canVote(player.rankType, subject.stage)) {
    return rejected('not-eligible');
  }
  if (!subject.options.some((o) => o.value === input.answer)) return rejected('bad-answer');
  const reasonProblem = asksBlockReason(subject.questionKey)
    ? blockReasonProblem(input.answer, input.blockReason)
    : input.blockReason
    ? 'unexpected'
    : null;
  if (reasonProblem) return rejected('bad-block-reason');

  // Ratings, hidden checks and yes/no all reach the ledger here; `creditLateJudgment` carries its own check.
  const owned = await trx
    .selectFrom('Image')
    .select('id')
    .where('id', '=', subject.imageId)
    .where('userId', '=', input.userId)
    .executeTakeFirst();
  if (owned) return rejected('own-image');

  let answered = trx
    .selectFrom('KnightsVote')
    .select('playerId')
    .where('itemId', '=', subject.itemId)
    .where('playerId', '=', input.userId);
  if (subject.repeatAfter) answered = answered.where('createdAt', '>=', utc(subject.repeatAfter));
  const already = await answered.limit(1).executeTakeFirst();
  if (already) return rejected('already-voted');

  if (!subject.ownJudgmentRule && !subject.repeatAfter) {
    const judged = await trx
      .selectFrom('KnightsVote')
      .select('playerId')
      .where('playerId', '=', input.userId)
      .where('imageId', '=', subject.imageId)
      .where('questionKey', '=', subject.questionKey)
      .limit(1)
      .executeTakeFirst();
    if (judged) return rejected('already-voted');
  }

  const smites = await activeSmiteCount(trx, input.userId);
  // A career reset is pending; the player does not play on until it is done.
  if (smites >= SMITES.max) return rejected('reset-pending');

  const { belowBar } = standingOf(player.rankType, await ledgerOf(trx, input.userId));
  const computed = voteWeight({
    rank: player.rankType,
    level: levelForExp(player.exp),
    smites,
    belowBar,
  });
  // A vote that weighs nothing could still be the one that tips a split into a decision, so it is refused. A held
  // player's vote is the exception: it is recorded, graded and paid but stored at 0 (only when its computed weight is positive), which `decideChoice` and
  // `escalateExpired` ignore. Clearing the hold does not re-weight votes already cast.
  if (computed <= 0) return rejected('no-weight');
  const weight = player.held ? 0 : computed;
  const gold = goldForRank(player.rankType, belowBar);

  await trx
    .insertInto('KnightsVote')
    .values({
      itemId: subject.itemId,
      playerId: input.userId,
      createdAt: utc(input.now),
      questionKey: subject.questionKey,
      imageId: subject.imageId,
      stage: subject.stage,
      answer: input.answer,
      blockReason: input.blockReason || null,
      weight,
      xp: PROGRESSION.voteXp,
      gold,
      ...(subject.labelled ? { labelled: true } : {}),
    })
    .execute();
  metrics.vote(voteKind(subject));
  return {
    status: 'inserted',
    player: { rankType: player.rankType, startAt: player.startAt, level: levelForExp(player.exp) },
    gold,
    weight,
  };
}

/**
 * Writes the ledger row of a player's report of a rating image (`recordImageReport`): it weighs nothing and pays nothing
 * until the moderators rule, and it is the player's one judgment of that image.
 */
export async function insertReportRow(
  trx: Transaction<DB>,
  report: {
    playerId: number;
    itemId: number;
    questionKey: string;
    imageId: number;
    stage: string;
    reason: BlockReason;
    now: Date;
  }
): Promise<void> {
  await trx
    .insertInto('KnightsVote')
    .values({
      itemId: report.itemId,
      playerId: report.playerId,
      createdAt: utc(report.now),
      questionKey: report.questionKey,
      imageId: report.imageId,
      stage: report.stage,
      answer: BLOCKED_ANSWER,
      blockReason: report.reason,
      weight: 0,
      gold: 0,
      xp: 0,
    })
    .execute();
}

/**
 * Pays the immediate part of a vote: XP, then the day's tally and pending gold clamped to the level's daily cap.
 * Must run after the player row is locked (`recordVoteDay` relies on it).
 */
export async function creditVote(
  trx: Transaction<DB>,
  input: {
    userId: number;
    itemId: number;
    now: Date;
    player: { rankType: string; startAt: Date; level: number };
    gold: number;
  }
): Promise<void> {
  await trx
    .updateTable('NewOrderPlayer')
    .set({ exp: sql<number>`"exp" + ${PROGRESSION.voteXp}` })
    .where('userId', '=', input.userId)
    .execute();

  const day = await recordVoteDay(trx, {
    playerId: input.userId,
    rank: input.player.rankType,
    level: input.player.level,
    gold: input.gold,
    now: input.now,
    startAt: input.player.startAt,
  });
  if (day.gold !== input.gold) {
    await trx
      .updateTable('KnightsVote')
      .set({ gold: day.gold })
      .where('itemId', '=', input.itemId)
      .where('playerId', '=', input.userId)
      .where('createdAt', '=', utc(input.now))
      .execute();
  }
  metrics.goldEarned('streak_bonus', day.bonus);
  if (day.gold > 0 || day.bonus > 0) {
    await trx
      .updateTable('NewOrderPlayer')
      .set({
        goldPending: sql<number>`"goldPending" + ${day.gold}`,
        goldEarned: sql<number>`"goldEarned" + ${day.bonus}`,
      })
      .where('userId', '=', input.userId)
      .execute();
  }
}

/** How recently an item must have settled for a judgment that arrives after it to count toward the Daily Watch. */
/**
 * Leaves out images whose creator the player has hidden or blocked. Who blocked the player is not read. Expects
 * `Image as img`. With `perRow` (`OFFSET 0` keeps it a correlated subplan) it is one primary-key probe per row read: for
 * a player with many such rows the plain anti-join can turn into a hash of all of them, which costs a short ordered read
 * its early exit. A subplan also rules out a parallel plan, so a long scan takes the plain form.
 */
export const notHiddenCreator =
  (userId: number, { perRow = true }: { perRow?: boolean } = {}) =>
  (eb: ExpressionBuilder<DB & { img: DB['Image'] }, 'img'>) => {
    const engaged = eb
      .selectFrom('UserEngagement as ue')
      .select(sql<number>`1`.as('one'))
      .where('ue.userId', '=', userId)
      .whereRef('ue.targetUserId', '=', 'img.userId')
      .where('ue.type', 'in', ['Hide', 'Block']);
    return eb.not(eb.exists(perRow ? engaged.offset(0) : engaged));
  };

type TagGroups = readonly { key: string; tags: readonly { id: number }[] }[];

/**
 * Leaves out images carrying an enabled tag of a preset group the player hides in Knights settings. Read inside the
 * query, so it cannot fail open; a player who hides nothing matches no group, and no groups at all is no filter. The
 * player's own hidden tags on the site never apply. Expects `Image as img`; `perRow` as in `notHiddenCreator`.
 */
export const notInHiddenTagGroups =
  (
    userId: number,
    { perRow = true, groups = KNIGHTS_TAG_GROUPS }: { perRow?: boolean; groups?: TagGroups } = {}
  ) =>
  () => {
    const rows = groups.flatMap((group) =>
      group.tags.map((tag) => sql`(${sql.lit(group.key)}, ${sql.lit(tag.id)})`)
    );
    if (rows.length === 0) return sql<SqlBool>`true`;
    return sql<SqlBool>`NOT EXISTS (
      SELECT 1 FROM "KnightsPlayer" kp
      JOIN (VALUES ${sql.join(rows)}) AS g(key, "tagId") ON g.key = ANY(kp."hiddenTagGroups")
      JOIN "TagsOnImageDetails" td ON td."tagId" = g."tagId" AND td."imageId" = img.id AND NOT td.disabled
      WHERE kp."playerId" = ${userId}${perRow ? sql` OFFSET 0` : sql``}
    )`;
  };

/** What may be served to the player: not a hidden or blocked creator's image, nor one in a tag group they hide. */
export const servedTo =
  (userId: number, options: { perRow?: boolean } = {}) =>
  (eb: ExpressionBuilder<DB & { img: DB['Image'] }, 'img'>) =>
    eb.and([notHiddenCreator(userId, options)(eb), notInHiddenTagGroups(userId, options)()]);

export const LATE_JUDGMENT_WINDOW_MS = 10 * 60_000;

/**
 * Counts a rating judgment toward the Daily Watch when its item settled shortly before the judgment arrived (it waited in
 * the player's prefetch buffer). Writes a ledger row that weighs nothing, pays no gold or XP and is already set aside, so
 * it never decides, grades or pays, but it is the player's one judgment of that image: a resend, or an image the player
 * already judged, is refused, and it counts in the ledger-based Watch of a career-reset day. The day's tally moves, and
 * the judgment that completes the Watch still pays the streak bonus. Under the same locks, in the same order, as
 * `castVote`, and refused while the player is paced, since its row counts toward the same limits. True when it counted.
 */
export async function creditLateJudgment(
  db: Kysely<DB>,
  {
    userId,
    itemId,
    answer,
    now,
    isModerator,
    voteLimits,
  }: {
    userId: number;
    itemId: number;
    answer: string;
    now: Date;
    isModerator?: boolean;
    voteLimits?: VoteLimits;
  }
): Promise<boolean> {
  const limits = await paceLimits({ isModerator }, { voteLimits });
  return db.transaction().execute(async (trx) => {
    await lockPlayerVoting(trx, userId);
    if (limits && (await overLimit(trx, userId, now, limits))) return false;
    const item = await trx
      .selectFrom('KnightsQueueItem as i')
      .innerJoin('KnightsQuestion as q', 'q.key', 'i.questionKey')
      .innerJoin('Image as img', 'img.id', 'i.imageId')
      .select([
        'img.userId as ownerId',
        'i.id',
        'i.status',
        'i.questionKey',
        'i.imageId',
        'i.minRank',
        'i.updatedAt',
        'i.appliedAt',
        'q.options',
      ])
      .where('i.id', '=', itemId)
      .where('i.questionKey', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      .where(servedTo(userId))
      .executeTakeFirst();
    // A reported item is only paused: a row written now would bar the player from judging it when it resumes.
    if (!item || ['Open', YESNO_REPORTED].includes(item.status) || item.ownerId === userId)
      return false;
    // A settled rating still waiting on its write-back can be rerouted, and a reroute regrades every vote on the item
    // (`regradeVotes`), this row included.
    if (item.status === 'Resolved' && item.appliedAt === null) return false;
    if (now.getTime() - item.updatedAt.getTime() > LATE_JUDGMENT_WINDOW_MS) return false;
    const options = (item.options as { value: string }[] | null) ?? [];
    if (!options.some((option) => option.value === answer)) return false;

    const judged = await trx
      .selectFrom('KnightsVote')
      .select(sql<number>`1`.as('one'))
      .where('playerId', '=', userId)
      .where('imageId', '=', item.imageId)
      .where('questionKey', '=', item.questionKey)
      .executeTakeFirst();
    if (judged) return false;

    const player = await trx
      .selectFrom('NewOrderPlayer')
      .select(['rankType', 'exp', 'startAt'])
      .where('userId', '=', userId)
      .forUpdate()
      .executeTakeFirst();
    // Any rank that judges the rating queue: the item may have moved up a stage before it settled.
    if (!player || !isRank(player.rankType) || !canVote(player.rankType, 'Knight')) return false;

    await trx
      .insertInto('KnightsVote')
      .values({
        itemId: item.id,
        playerId: userId,
        createdAt: utc(now),
        questionKey: item.questionKey,
        imageId: item.imageId,
        stage: item.minRank,
        answer,
        weight: 0,
        gold: 0,
        xp: 0,
        verdict: 'inconclusive',
        settledAt: utc(now),
      })
      .execute();
    const day = await recordVoteDay(trx, {
      playerId: userId,
      rank: player.rankType,
      level: levelForExp(player.exp),
      gold: 0,
      now,
      startAt: player.startAt,
    });
    metrics.goldEarned('streak_bonus', day.bonus);
    if (day.bonus > 0)
      await trx
        .updateTable('NewOrderPlayer')
        .set({ goldEarned: sql<number>`"goldEarned" + ${day.bonus}` })
        .where('userId', '=', userId)
        .execute();
    return true;
  });
}
