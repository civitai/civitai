import { sql, type ExpressionBuilder, type Kysely, type Transaction } from 'kysely';
import { REFERENCE_POOL, REFERENCE_SOURCE, REFERENCE_STATUS } from '@civitai/db/knights';
import type { DB } from '@civitai/db-schema/kysely';
import { BUCKET_LEVELS } from '../queue/feed';

/**
 * Each level bucket's share of the pool: an even split, because players draw a check from each bucket that has one with
 * equal odds (`hidden.service`), whatever its size.
 */
export const levelShare = (poolCap: number) =>
  Math.max(1, Math.floor(poolCap / BUCKET_LEVELS.length));

/** Whether review `r` has a moderator's vote: the serve list, the waiting count and the shortfall all read it. */
export const reviewHasVote = (
  eb: ExpressionBuilder<DB & { r: DB['KnightsInquisitorReview'] }, 'r'>
) =>
  eb.exists(
    eb
      .selectFrom('KnightsInquisitorVote as v')
      .select(sql<number>`1`.as('one'))
      .whereRef('v.reviewId', '=', 'r.id')
  );

export type LevelNeed = {
  /** The bucket's level flag, as a review's `consensusValue` and a check's `answer` store it. */
  level: string;
  /** Checks the bucket is short of its share: a review with one vote here may still finish. */
  open: number;
  /** `open` less the reviews here already one vote into their pair: how many more pairs to start. */
  need: number;
};

/** Every bucket's shortfall, in bucket order. */
export async function levelNeeds(
  db: Kysely<DB> | Transaction<DB>,
  poolCap: number
): Promise<LevelNeed[]> {
  const levels = BUCKET_LEVELS.map(String);
  const [active, halfVoted] = await Promise.all([
    db
      .selectFrom('KnightsReferenceImage')
      .select(['answer', sql<number>`count(*)::int`.as('n')])
      .where('pool', '=', REFERENCE_POOL.skillCheck)
      // Agreement skill checks fill no moderator quota.
      .where('source', '=', REFERENCE_SOURCE.inquisitor)
      .where('status', '=', REFERENCE_STATUS.active)
      .where('answer', 'in', levels)
      .groupBy('answer')
      .execute(),
    db
      .selectFrom('KnightsInquisitorReview as r')
      .select(['r.consensusValue as answer', sql<number>`count(*)::int`.as('n')])
      .where('r.status', '=', 'open')
      .where('r.consensusValue', 'in', levels)
      .where(reviewHasVote)
      .groupBy('r.consensusValue')
      .execute(),
  ]);
  const count = (rows: { answer: string; n: number }[], level: string) =>
    rows.find((row) => row.answer === level)?.n ?? 0;
  const share = levelShare(poolCap);
  return levels.map((level) => {
    const open = Math.max(0, share - count(active, level));
    return { level, open, need: Math.max(0, open - count(halfVoted, level)) };
  });
}

/** `needs` narrowed to the one level a moderator picked; all of them without a pick. */
export const atLevel = (needs: LevelNeed[], level?: string | null) =>
  level ? needs.filter((n) => n.level === level) : needs;

/**
 * Which reviews to serve, in order: pairs to finish on levels under their share, then each short level, neediest first.
 * Finishing a pair fills its level, so a level stops taking finished pairs once it reaches its share.
 */
export function servingPlan(needs: LevelNeed[]) {
  return {
    finish: needs.filter((n) => n.open > 0),
    // A stable sort keeps bucket order between equally short levels.
    start: needs.filter((n) => n.need > 0).sort((a, b) => b.need - a.need),
  };
}
