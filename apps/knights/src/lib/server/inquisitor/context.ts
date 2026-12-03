import { sql, type Kysely } from 'kysely';
import {
  readVoteTallies,
  readWithoutJit,
  tallyByAnswer,
  type KnightsAnswerTally,
} from '@civitai/db/knights';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { KNIGHTS_NSFW_LEVEL_QUESTION } from '@civitai/shared/new-order';
import { civitaiSiteUrl } from '../site-url';
import { countServableReviews, type ReviewOffer } from './review.service';
import { DEFAULT_SKILL_CHECKS } from '../skill-check/config';
import { failClosed } from '../skill-check/eligible';
import { levelNeeds, servingPlan } from '../skill-check/quota';
import { BUCKET_LEVELS } from '../queue/feed';

export type ReviewSidebar = {
  /** The players' settled level, by its label. */
  consensus: string;
  /** The image's level now, by its label. */
  current: string;
  /** The settled item's counted votes, by answer and the stage they came at. */
  votes: KnightsAnswerTally[];
  imageUrl: string;
  postUrl: string | null;
  prompt: string | null;
  /** The image's enabled tags, most confident first, at most `SIDEBAR_TAGS`. */
  tags: string[];
  creator: { username: string; url: string } | null;
};

const SIDEBAR_TAGS = 30;

/** What a moderator sees beside a review: the Knights' verdict and where to look the image up on the site. */
export async function reviewSidebar(
  db: Kysely<DB>,
  review: Pick<ReviewOffer, 'queueItemId' | 'imageId' | 'consensusValue' | 'currentLevel'>
): Promise<ReviewSidebar> {
  const [question, tallies, image, tags] = await Promise.all([
    db
      .selectFrom('KnightsQuestion')
      .select('options')
      .where('key', '=', KNIGHTS_NSFW_LEVEL_QUESTION)
      .executeTakeFirst(),
    readVoteTallies(db, [review.queueItemId]),
    db
      .selectFrom('Image as img')
      .leftJoin('User as u', 'u.id', 'img.userId')
      .select([
        'img.postId',
        'u.username',
        sql<string | null>`"img"."meta"->>'prompt'`.as('prompt'),
      ])
      .where('img.id', '=', review.imageId)
      .executeTakeFirst(),
    db
      .selectFrom('TagsOnImageDetails as td')
      .innerJoin('Tag as t', 't.id', 'td.tagId')
      .select('t.name')
      .where('td.imageId', '=', review.imageId)
      .where('td.disabled', '=', false)
      .orderBy('td.confidence', 'desc')
      .orderBy('t.name', 'asc')
      .limit(SIDEBAR_TAGS)
      .execute(),
  ]);
  const options = Array.isArray(question?.options)
    ? (question.options as { value: string; label: string }[])
    : [];
  const labels = new Map(options.map((o) => [o.value, o.label]));
  const site = civitaiSiteUrl();
  return {
    consensus: labels.get(review.consensusValue) ?? review.consensusValue,
    current: labels.get(String(review.currentLevel)) ?? String(review.currentLevel),
    votes: tallyByAnswer(tallies, labels),
    imageUrl: `${site}/images/${review.imageId}`,
    postUrl: image?.postId ? `${site}/posts/${image.postId}` : null,
    prompt: image?.prompt || null,
    tags: tags.map((t) => t.name),
    creator: image?.username
      ? { username: image.username, url: `${site}/user/${encodeURIComponent(image.username)}` }
      : null,
  };
}

export type ModeratorStats = {
  votesThisWeek: number;
  /**
   * Open reviews this moderator could be served now, counting on each level no more than its share of the pool still
   * needs, up to `WAITING_CAP`; null when that cannot be read.
   */
  waiting: number | null;
  /** More than `WAITING_CAP` are waiting. */
  waitingMore: boolean;
  /** `waiting` per level (keyed by level flag, every level present), each up to `WAITING_CAP`; null when `waiting` is. */
  waitingByLevel: Record<string, number> | null;
  /** Of the closed reviews they voted on, the share the other moderator gave the same level; null with none. */
  agreementRate: number | null;
};

const WEEK_MS = 7 * 86_400_000;
export const WAITING_CAP = 1000;
const WAITING_TIMEOUT_MS = 5_000;

export async function moderatorStats(
  db: Kysely<DB>,
  {
    moderatorId,
    now,
    poolCap = DEFAULT_SKILL_CHECKS.poolCap,
    skipped = [],
  }: { moderatorId: number; now: Date; poolCap?: number; skipped?: readonly number[] }
): Promise<ModeratorStats> {
  const [week, waiting, closed] = await Promise.all([
    db
      .selectFrom('KnightsInquisitorVote')
      .select(sql<number>`count(*)::int`.as('n'))
      .where('moderatorId', '=', moderatorId)
      .where('createdAt', '>=', utc(new Date(now.getTime() - WEEK_MS)))
      .executeTakeFirstOrThrow(),
    // Only the reviews this moderator could be served now: on each short level, pairs to finish up to what it is short
    // and new reviews up to the pairs it still needs to start. Counted up to a cap; unreadable, unknown (fail closed).
    failClosed(
      db,
      'review-stats',
      () =>
        readWithoutJit(db, async (q) => {
          await sql.raw(`SET LOCAL statement_timeout = ${WAITING_TIMEOUT_MS}`).execute(q);
          const plan = servingPlan(await levelNeeds(q, poolCap));
          const counts = [
            ...plan.finish.map((n) => ({ voted: true, level: n.level, cap: n.open })),
            ...plan.start.map((n) => ({ voted: false, level: n.level, cap: n.need })),
          ].map(({ level, cap, ...rest }) => ({
            ...rest,
            levels: [level],
            cap: Math.min(cap, WAITING_CAP + 1),
          }));
          const byLevel: Record<string, number> = Object.fromEntries(
            BUCKET_LEVELS.map((level) => [String(level), 0])
          );
          for (const { cap, ...filter } of counts) {
            const found = (
              await countServableReviews(q, moderatorId, now, cap, { ...filter, skipped })
            ).n;
            byLevel[filter.levels[0]] += found;
          }
          return { n: Object.values(byLevel).reduce((sum, found) => sum + found, 0), byLevel };
        }),
      null
    ),
    db
      .selectFrom('KnightsInquisitorReview as r')
      .innerJoin('KnightsInquisitorVote as v', 'v.reviewId', 'r.id')
      .select([
        sql<number>`count(*) FILTER (WHERE "r"."status" = 'confirmed')::int`.as('agreed'),
        sql<number>`count(*)::int`.as('n'),
      ])
      .where('v.moderatorId', '=', moderatorId)
      .where('r.status', 'in', ['confirmed', 'split'])
      .executeTakeFirstOrThrow(),
  ]);
  return {
    votesThisWeek: Number(week.n),
    waiting: waiting ? Math.min(Number(waiting.n), WAITING_CAP) : null,
    waitingMore: waiting ? Number(waiting.n) > WAITING_CAP : false,
    waitingByLevel: waiting
      ? Object.fromEntries(
          Object.entries(waiting.byLevel).map(([level, n]) => [level, Math.min(n, WAITING_CAP)])
        )
      : null,
    agreementRate: Number(closed.n) > 0 ? Number(closed.agreed) / Number(closed.n) : null,
  };
}
