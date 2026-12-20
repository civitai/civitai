import { sql, type Kysely, type SqlBool } from 'kysely';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { REFERENCE_POOL, REFERENCE_SOURCE, REFERENCE_STATUS } from '@civitai/db/knights';
import { logToAxiom } from '../axiom';
import { AGREEMENT_INTAKE } from './agreement-intake.service';
import { HARVEST } from './config';

/** The bar an agreement check must clear before it grades anyone. */
export const PROMOTION = {
  /** Distinct weighted players, source voters left out. */
  minPlayers: 20,
  /** Share of those players who gave exactly the check's answer. */
  minExact: 0.8,
} as const;

export type ProbationReview = { promoted: number; retired: number; demoted: number };

const DAY_MS = 86_400_000;

type Tally = {
  id: number;
  imageId: number;
  answer: string;
  status: string;
  players: number;
  exact: number;
};

/**
 * Every agreement check in the hidden-check pool (probation, plus active ones from before promotion moved checks into
 * the skill pool), with its distinct weighted players and how many of them gave exactly its answer. A player who also
 * voted on the image outside the check (the queue item it came from) is not counted: a verdict cannot confirm itself.
 *
 * One LATERAL per check, so the source-voter probe runs per vote on ("playerId","imageId") rather than as one anti-join
 * over the ledger. `v` reaches back as far as an agreement check lives (`freshMaxAgeDays`); `own` a further
 * `AGREEMENT_INTAKE.maxAgeDays`, since the verdict it came from can predate it by that much.
 */
function tallies(db: Kysely<DB>, now: Date) {
  const votesSince = new Date(now.getTime() - HARVEST.freshMaxAgeDays * DAY_MS);
  const ownSince = new Date(
    now.getTime() - (HARVEST.freshMaxAgeDays + AGREEMENT_INTAKE.maxAgeDays) * DAY_MS
  );
  return db
    .selectFrom('KnightsReferenceImage as k')
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('KnightsVote as v')
          .select([
            sql<number>`count(DISTINCT v."playerId")::int`.as('players'),
            sql<number>`count(DISTINCT v."playerId") FILTER (WHERE v."answer" = k."answer")::int`.as(
              'exact'
            ),
          ])
          .where(sql<SqlBool>`v."itemId" = -k."id"`)
          .where('v.createdAt', '>=', utc(votesSince))
          // A held player's vote carries no weight in any verdict, so none here either.
          .where('v.weight', '>', 0)
          .where(
            sql<SqlBool>`NOT EXISTS (SELECT 1 FROM "KnightsVote" own WHERE own."playerId" = v."playerId" AND own."imageId" = k."imageId" AND own."questionKey" = k."questionKey" AND own."itemId" > 0 AND own."createdAt" >= ${utc(
              ownSince
            )})`
          )
          .as('t'),
      (join) => join.onTrue()
    )
    .select(['k.id', 'k.imageId', 'k.answer', 'k.status', 't.players', 't.exact'])
    .where('k.pool', '=', REFERENCE_POOL.hiddenCheck)
    .where('k.source', '=', REFERENCE_SOURCE.agreement)
    .where('k.status', 'in', [REFERENCE_STATUS.probation, REFERENCE_STATUS.active]);
}

const passes = (t: Tally) =>
  t.players >= PROMOTION.minPlayers && t.exact / t.players >= PROMOTION.minExact;
const fails = (t: Tally) => t.players >= PROMOTION.minPlayers && !passes(t);

/**
 * Settles agreement checks by the answers they collected. A check answered by at least `PROMOTION.minPlayers` players,
 * `PROMOTION.minExact` of them exactly, moves into the skill pool, active, and grades Knights and Acolytes from then on.
 * One under the bar with enough players is retired. With too few players, a probation check waits and an active one
 * (from before this bar) goes back to probation. Skill checks are not reviewed here; they retire on the ledger rule in
 * `gradeHiddenVotes`.
 *
 * A probation share of 0 pauses it, as it pauses intake and serving probation. One transaction, so a failure moves nothing.
 */
export async function reviewProbation(
  db: Kysely<DB>,
  { now, probationShare }: { now: Date; probationShare: number }
): Promise<ProbationReview> {
  if (probationShare <= 0) return { promoted: 0, retired: 0, demoted: 0 };
  const { review, moved } = await db.transaction().execute(async (trx) => {
    const rows = (await tallies(trx as unknown as Kysely<DB>, now).execute()) as Tally[];
    const at = utc(now);
    // The ids the update moved: a row another path changed since the tally is left alone, and not logged.
    const update = async (ids: number[], set: { pool?: string; status: string }) => {
      if (ids.length === 0) return new Set<number>();
      const result = await trx
        .updateTable('KnightsReferenceImage')
        .set({ ...set, updatedAt: at })
        .where('id', 'in', ids)
        .where('pool', '=', REFERENCE_POOL.hiddenCheck)
        .where('source', '=', REFERENCE_SOURCE.agreement)
        .where('status', 'in', [REFERENCE_STATUS.probation, REFERENCE_STATUS.active])
        .returning('id')
        .execute();
      return new Set(result.map((r) => r.id));
    };
    const promote = rows.filter(passes);
    const retire = rows.filter(fails);
    const demote = rows.filter(
      (t) => t.status === REFERENCE_STATUS.active && t.players < PROMOTION.minPlayers
    );
    const promoted = await update(
      promote.map((t) => t.id),
      { pool: REFERENCE_POOL.skillCheck, status: REFERENCE_STATUS.active }
    );
    const retired = await update(
      retire.map((t) => t.id),
      { status: REFERENCE_STATUS.retired }
    );
    const demoted = await update(
      demote.map((t) => t.id),
      { status: REFERENCE_STATUS.probation }
    );
    return {
      review: { promoted: promoted.size, retired: retired.size, demoted: demoted.size },
      moved: {
        promoted: promote.filter((t) => promoted.has(t.id)),
        retired: retire.filter((t) => retired.has(t.id)),
      },
    };
  });
  // Logged once committed, as one event per run: per-row events past the Axiom client's in-flight cap are dropped.
  // The promoted and retired ids let a revert find them (demotions are not logged).
  const entry = (t: (typeof moved.promoted)[number]) => ({
    id: t.id,
    imageId: t.imageId,
    answer: t.answer,
    players: t.players,
    exact: t.exact / t.players,
  });
  if (moved.promoted.length + moved.retired.length > 0)
    void logToAxiom({
      type: 'info',
      name: 'knights-agreement-review',
      payload: { promoted: moved.promoted.map(entry), retired: moved.retired.map(entry) },
    });
  return review;
}
