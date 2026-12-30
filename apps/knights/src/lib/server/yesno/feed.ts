import { createHash } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { slotOf, unit } from '../hidden/hidden.service';
import { hiddenAxesOf } from '../knights-tag-groups';
import { hiddenTagGroups } from '../player-prefs';
import { servedTo } from '../queue/queue.service';
import { stagesWorkedBy } from '../queue/ranks';
import { isRank } from '../ranks';
import { headingOf } from './headings';
import { playableItems } from './items';
import { MOD_TAG_REVIEW_AXIS, readWithoutJit } from '@civitai/db/knights';
import { axisKey, CONTENT_CHECK_AXIS, YESNO_KEY_PREFIX } from './keys';
import { notReporterOf } from './rating-report';

const TAG_REVIEW_KEY = axisKey(MOD_TAG_REVIEW_AXIS);
const CONTENT_CHECK_KEY = axisKey(CONTENT_CHECK_AXIS);

type Executor = Kysely<DB> | Transaction<DB>;

/** The only thing a player is given about a yes/no question: its words, its image, its category heading, and a banner when a new stretch begins. */
export type YesNoOffer = {
  itemId: number;
  prompt: string;
  imageKey: string;
  width: number | null;
  height: number | null;
  /** Display text for the axis, on every question of the stretch. */
  category: { heading: string };
  /** Set only on the first question of a stretch. */
  banner: { heading: string } | null;
  /** The player may report it: every question but a tag review item or a content check. */
  reportable: boolean;
};

function unanswered(
  db: Executor,
  userId: number,
  axis: string,
  stages: string[],
  exclude: number[]
) {
  return (
    playableItems(db, { tagReview: axis === TAG_REVIEW_KEY })
      .where('i.questionKey', '=', axis)
      .where('i.minRank', 'in', stages)
      .where('img.userId', 'is distinct from', userId)
      .where(servedTo(userId))
      .$if(axis === CONTENT_CHECK_KEY, (qb) => qb.where(notReporterOf(userId)))
      .$if(exclude.length > 0, (qb) => qb.where('i.id', 'not in', exclude))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('KnightsVote as v')
              .select(sql<number>`1`.as('one'))
              .whereRef('v.itemId', '=', 'i.id')
              .where('v.playerId', '=', userId)
          )
        )
      )
      // A player who reported a question is never dealt it again, whatever becomes of the report.
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('KnightsQuestionReport as qr')
              .select(sql<number>`1`.as('one'))
              .whereRef('qr.itemId', '=', 'i.id')
              .where('qr.playerId', '=', userId)
          )
        )
      )
      // The same words about the same image under another id are the same question, except for tag review: a re-flagged
      // tag is asked again as a new item (a new episode) with the same words, and is judged afresh.
      .$if(axis !== TAG_REVIEW_KEY, (qb) =>
        qb.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('KnightsVote as v')
                .innerJoin('KnightsQueueItem as o', 'o.id', 'v.itemId')
                .select(sql<number>`1`.as('one'))
                .where('v.playerId', '=', userId)
                .whereRef('o.imageId', '=', 'i.imageId')
                .whereRef('o.prompt', '=', 'i.prompt')
            )
          )
        )
      )
      .select(['i.id', 'i.prompt', 'img.url as imageKey', 'img.width', 'img.height'])
      // Questions already under way first, so they reach their consensus and stop being asked.
      .orderBy('i.voteCount', 'desc')
      .orderBy('i.priority', 'asc')
      .orderBy('i.id', 'asc')
      .limit(1)
  );
}

/**
 * The axes of yes/no questions already handed out ahead of the player (oldest first) that they have not answered yet, so
 * the stretch counts them as if they were judged. One already on the ledger is left out: its vote counts there.
 */
async function aheadAxes(db: Executor, userId: number, ahead: number[]): Promise<string[]> {
  if (ahead.length === 0) return [];
  const rows = await db
    .selectFrom('KnightsQueueItem as i')
    .select(['i.id', 'i.questionKey'])
    .where('i.id', 'in', ahead)
    .where('i.audience', 'is not', null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('KnightsVote as v')
            .select(sql<number>`1`.as('one'))
            .whereRef('v.itemId', '=', 'i.id')
            .where('v.playerId', '=', userId)
        )
      )
    )
    .execute();
  const axisOf = new Map(rows.map((r) => [r.id, r.questionKey]));
  return ahead.flatMap((id) => axisOf.get(id) ?? []);
}

/** The player's latest yes/no axis and how many in a row they have answered (or been handed ahead) on it. */
async function currentStretch(db: Executor, userId: number, stretch: number, ahead: number[]) {
  const pending = (await aheadAxes(db, userId, ahead)).reverse();
  const recent = await db
    .selectFrom('KnightsVote as v')
    .innerJoin('KnightsQueueItem as i', 'i.id', 'v.itemId')
    .select('v.questionKey')
    .where('v.playerId', '=', userId)
    .where('i.audience', 'is not', null)
    .orderBy('v.createdAt', 'desc')
    .limit(stretch)
    .execute();
  const latest = [...pending, ...recent.map((r) => r.questionKey)];
  const axis = latest[0] ?? null;
  let run = 0;
  while (run < latest.length && latest[run] === axis) run++;
  return { axis, run };
}

/**
 * The yes/no question for this feed slot, or null for a rating. The roll is fixed per player until they answer something, so reloading
 * the page does not change it. A stretch is `stretch` questions of one axis; the next axis starts with a banner. `force` skips the roll
 * (used when there is no rating to show).
 */
export async function pickYesNo(
  db: Executor,
  input: {
    userId: number;
    rank: string;
    secret: string;
    share: number;
    stretch: number;
    /** The moderator tag review source is switched on: its axis is offered, whatever `share` says. */
    tagReview?: boolean;
    /** Content checks on reported images are offered, ahead of every other axis. */
    reviews?: boolean;
    force?: boolean;
    /** Question ids the player has skipped. */
    exclude?: number[];
    /** Yes/no question ids already handed out ahead of the player, oldest first, which the stretch counts as judged. */
    ahead?: number[];
    /** Rolls for an item the player has not reached yet; unset, the roll is fixed by their last vote. */
    slot?: number;
  }
): Promise<YesNoOffer | null> {
  if (!isRank(input.rank)) return null;
  const stages = stagesWorkedBy(input.rank);
  if (stages.length === 0) return null;

  if (!input.force) {
    if (input.share <= 0) return null;
    const digest = createHash('sha256')
      .update(
        `${input.secret}:yesno:${input.userId}:${input.slot ?? (await slotOf(db, input.userId))}`
      )
      .digest();
    if (unit(digest, 0) >= input.share) return null;
  }

  const hiddenAxes = new Set(hiddenAxesOf(await hiddenTagGroups(db, input.userId)).map(axisKey));
  const axes = (
    await db
      .selectFrom('KnightsQuestion')
      .select('key')
      .where('kind', '=', 'bool')
      .where('active', '=', true)
      .where('key', 'like', `${YESNO_KEY_PREFIX}%`)
      .orderBy('key', 'asc')
      .execute()
  )
    .map((q) => q.key)
    .filter((key) => !hiddenAxes.has(key))
    // The tag review axis and content checks follow their own switches; every other axis follows the share.
    .filter((key) => {
      if (key === TAG_REVIEW_KEY) return input.tagReview === true;
      if (key === CONTENT_CHECK_KEY) return input.reviews === true;
      return input.share > 0;
    });
  if (axes.length === 0) return null;

  const { axis: current, run } = await currentStretch(
    db,
    input.userId,
    input.stretch,
    input.ahead ?? []
  );
  const at = current ? axes.indexOf(current) : -1;
  // Stay on the axis for the rest of its stretch, then try the others in turn, wrapping back to it last.
  const order = [
    ...axes.filter((key) => key === CONTENT_CHECK_KEY),
    ...(current && run < input.stretch && at !== -1 ? [current] : []),
    ...axes.slice(at + 1),
    ...axes.slice(0, at + 1),
  ];

  for (const axis of order) {
    const found = await readWithoutJit(db, (trx) =>
      unanswered(trx, input.userId, axis, stages, input.exclude ?? []).executeTakeFirst()
    );
    if (!found) continue;
    const heading = headingOf(axis, YESNO_KEY_PREFIX);
    return {
      itemId: found.id,
      prompt: found.prompt ?? '',
      imageKey: found.imageKey,
      width: found.width,
      height: found.height,
      category: { heading },
      banner: axis === current ? null : { heading },
      reportable: axis !== TAG_REVIEW_KEY && axis !== CONTENT_CHECK_KEY,
    };
  }
  return null;
}
