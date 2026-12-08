import { sql, type Kysely, type SqlBool, type Transaction } from 'kysely';
import { readWithoutJit, REFERENCE_SOURCE, REFERENCE_STATUS } from '@civitai/db/knights';
import { servableImage } from '../image-gate';
import { utc } from '@civitai/db/kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { mirrorXp, type XpDelta, type XpMirror } from '../progression/legacy-exp';
import { payOutVotes, type GradedVote } from '../progression/progression';
import { metrics } from '../metrics';
import { SMITES } from '../smites/config';
import { activeSmiteCount, issueSmite, resetNow, type ResetDeps } from '../smites/smites.service';
import type { HiddenCheckSettings } from './config';
import { isCloseAnswer, isSevereUnderRating } from './hidden.service';
import { spendShield } from '../daily/daily.service';
import { SMITE_REASON } from './notices';
import { logToAxiom } from '../axiom';

type Executor = Kysely<DB> | Transaction<DB>;
type Due = GradedVote & { answer: string };

/** What grading one check did: its verdict, the warning or smite it cost, and the player's active smites after it. */
export type CheckOutcome = {
  playerId: number;
  verdict: 'correct' | 'failed' | 'inconclusive';
  /** `close`: one level off the known answer, graded inconclusive (`isCloseAnswer`). */
  consequence: 'warning' | 'smite' | 'shielded' | 'close' | null;
  smites: number;
};

/**
 * Why a mod-confirmed check should stop serving, from Knights' answers since it entered the pool, or null to keep it.
 * `failures`: players split on it (too many answers two or more levels off). `misses`: most answers miss it, one level off
 * included, so the image is borderline.
 */
export function unreliableCheck(
  { graded, failed, close }: { graded: number; failed: number; close: number },
  settings: Pick<
    HiddenCheckSettings,
    | 'retireMinAnswers'
    | 'skillCheckRetireFailureRate'
    | 'skillCheckRetireMissMinAnswers'
    | 'skillCheckRetireMissRate'
  >
): 'failures' | 'misses' | null {
  if (graded >= settings.retireMinAnswers && failed > graded * settings.skillCheckRetireFailureRate)
    return 'failures';
  const answered = graded + close;
  if (
    answered >= settings.skillCheckRetireMissMinAnswers &&
    failed + close > answered * settings.skillCheckRetireMissRate
  )
    return 'misses';
  return null;
}

type GradeResult = {
  outcomes: CheckOutcome[];
  xp: XpDelta[];
  resetFor: number[];
  /** Mod-confirmed checks this grading retired as unreliable; the caller pardons their smites once committed (`pardonSmitesOf`). */
  retired: number[];
};

/**
 * Grades checks inside the caller's transaction: verdict, payout (bulk XP and gold for a right answer, nothing for a wrong one,
 * and a right answer works smites off), and a warning or smite for a wrong one. `resetFor` holds the players who reached the
 * smite limit; the caller resets them once the transaction has committed.
 */
export async function gradeHiddenVotes(
  trx: Executor,
  due: Due[],
  { now, settings }: { now: Date; settings: HiddenCheckSettings }
): Promise<GradeResult> {
  if (due.length === 0) return { outcomes: [], xp: [], resetFor: [], retired: [] };
  const retiredChecks = new Set<number>();

  // Player rows first, in id order, before any reference image: the vote path holds its player row when it grades, so both
  // paths lock player then reference and cannot deadlock. A no-op for a player this transaction already holds.
  await trx
    .selectFrom('NewOrderPlayer')
    .select('userId')
    .where('userId', 'in', [...new Set(due.map((v) => v.playerId))])
    .orderBy('userId', 'asc')
    .forUpdate()
    .execute();

  // A check whose image has since gone (removed, blocked, unpublished, on a post Knights does not show) is not graded: nothing is paid or penalised.
  const known = new Map(
    (
      await readWithoutJit(trx, (trx) =>
        trx
          .selectFrom('KnightsReferenceImage as r')
          .innerJoin('Image as img', 'img.id', 'r.imageId')
          .innerJoin('Post as p', 'p.id', 'img.postId')
          .select(['r.id', 'r.answer'])
          .where('r.id', 'in', [...new Set(due.map((v) => -v.itemId))])
          // A reference retired after the answer (e.g. a bad ruling pulled) no longer grades anyone.
          .where('r.status', '=', REFERENCE_STATUS.active)
          .where(servableImage)
          .execute()
      )
    ).map((r) => [r.id, r.answer])
  );
  const gradedVotes = due.map((v) => {
    const answer = known.get(-v.itemId);
    const close = answer !== undefined && isCloseAnswer(v.answer, answer);
    return {
      ...v,
      close,
      verdict: (answer === undefined || close
        ? 'inconclusive'
        : v.answer === answer
        ? 'correct'
        : 'failed') as CheckOutcome['verdict'],
    };
  });
  for (const v of gradedVotes) {
    await trx
      .updateTable('KnightsVote')
      // `close` is marked here, before the retire tally below reads it, so the notice and the judgment history can say so.
      .set(v.close ? { verdict: v.verdict, consequence: 'close' } : { verdict: v.verdict })
      .where('itemId', '=', v.itemId)
      .where('playerId', '=', v.playerId)
      .where('createdAt', '=', utc(v.createdAt))
      .execute();
    // A close answer is no failure for the player but still a miss on the reference, so borderline checks keep retiring.
    if (v.verdict !== 'inconclusive' || v.close) {
      await trx
        .updateTable('KnightsReferenceImage')
        .set({
          answers: sql<number>`"answers" + 1`,
          failures: sql<number>`"failures" + ${v.verdict === 'failed' || v.close ? 1 : 0}`,
        })
        .where('id', '=', -v.itemId)
        .execute();
    }
  }

  // A check most players get wrong more likely has a wrong or unclear known answer than bad-faith players: stop serving it.
  const counted = [
    ...new Set(
      gradedVotes.filter((v) => v.verdict !== 'inconclusive' || v.close).map((v) => -v.itemId)
    ),
  ];
  if (counted.length > 0) {
    await trx
      .updateTable('KnightsReferenceImage')
      .set({ status: REFERENCE_STATUS.retired, updatedAt: utc(now) })
      .where('id', 'in', counted)
      .where('status', '=', REFERENCE_STATUS.active)
      .where('source', 'not in', [REFERENCE_SOURCE.core, REFERENCE_SOURCE.inquisitor])
      .where('answers', '>=', settings.retireMinAnswers)
      .where(sql<SqlBool>`"failures" > "answers" * ${settings.retireFailureRate}::float8`)
      .execute();
    // Acolytes answer mod-confirmed checks too, by exact match, so the shared counters would let them retire a check two
    // moderators agreed on. These retire on Knights' own answers in the ledger instead, counted from when the row entered the
    // pool (`harvestedAt`), so votes on its earlier life do not count. Two rules, either one retires: too many hard failures
    // (players split on the image), or most answers missing it, one level off included (the image is borderline).
    const tallies = await trx
      .selectFrom('KnightsReferenceImage as r')
      .innerJoinLateral(
        (eb) =>
          eb
            .selectFrom('KnightsVote as v')
            .select([
              sql<number>`count(*) FILTER (WHERE v."verdict" IN ('correct', 'failed'))::int`.as(
                'graded'
              ),
              sql<number>`count(*) FILTER (WHERE v."verdict" = 'failed')::int`.as('failed'),
              sql<number>`count(*) FILTER (WHERE v."verdict" = 'inconclusive' AND v."consequence" = 'close')::int`.as(
                'close'
              ),
            ])
            .where(sql<SqlBool>`v."itemId" = -"r"."id" AND v."createdAt" >= "r"."harvestedAt"`)
            .as('t'),
        (join) => join.onTrue()
      )
      .select(['r.id', 't.graded', 't.failed', 't.close'])
      // Not filtered on `active`: a check a concurrent grading retired after `known` was read must still cost nothing here.
      .select('r.status')
      .where('r.id', 'in', counted)
      .where('r.source', '=', REFERENCE_SOURCE.inquisitor)
      .execute();
    const unreliable = tallies.flatMap((t) => {
      const reason = t.status === REFERENCE_STATUS.active ? unreliableCheck(t, settings) : null;
      return reason ? [{ id: t.id, reason }] : [];
    });
    // Retired since `known` was read, by another grading's tally: skip its consequences and pardon it again once committed.
    for (const t of tallies)
      if (t.status !== REFERENCE_STATUS.active && unreliableCheck(t, settings))
        retiredChecks.add(t.id);
    if (unreliable.length > 0) {
      await trx
        .updateTable('KnightsReferenceImage')
        .set({ status: REFERENCE_STATUS.retired, updatedAt: utc(now) })
        .where(
          'id',
          'in',
          unreliable.map((u) => u.id)
        )
        .execute();
    }
    for (const reason of ['failures', 'misses'] as const)
      metrics.skillChecksRetired(reason, unreliable.filter((u) => u.reason === reason).length);
    for (const u of unreliable) {
      const { graded, failed, close } = tallies.find((t) => t.id === u.id)!;
      void logToAxiom({
        type: 'info',
        name: 'knights-skill-check-retired',
        payload: { checkId: u.id, rule: u.reason, graded, failed, close },
      });
    }
    for (const u of unreliable) retiredChecks.add(u.id);
  }

  const paid = await payOutVotes(trx, gradedVotes, now);

  const players = await trx
    .selectFrom('NewOrderPlayer')
    .select(['userId', 'startAt', 'rankType'])
    .where('userId', 'in', [...new Set(gradedVotes.map((v) => v.playerId))])
    .execute();
  const startAt = new Map(players.map((p) => [p.userId, p.startAt]));
  const rankOf = new Map(players.map((p) => [p.userId, p.rankType]));
  const resetFor = new Set<number>();
  const outcomes: CheckOutcome[] = [];
  for (const v of gradedVotes) {
    const since = startAt.get(v.playerId);
    if (v.close) {
      outcomes.push({
        playerId: v.playerId,
        verdict: v.verdict,
        consequence: 'close',
        smites: await activeSmiteCount(trx, v.playerId),
      });
      continue;
    }
    // A wrong answer from before the last career reset was wiped with it, and a check this grading just retired as
    // unreliable costs nothing.
    if (v.verdict !== 'failed' || !since || v.createdAt < since || retiredChecks.has(-v.itemId)) {
      outcomes.push({
        playerId: v.playerId,
        verdict: v.verdict,
        consequence: null,
        smites: await activeSmiteCount(trx, v.playerId),
      });
      continue;
    }

    const windowStart = new Date(
      Math.max(now.getTime() - settings.failureWindowHours * 3_600_000, since.getTime())
    );
    const { n } = await trx
      .selectFrom('KnightsVote')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('playerId', '=', v.playerId)
      .where('itemId', '<', 0)
      .where('consequence', 'in', ['warning', 'smite', 'shielded'])
      .where('settledAt', '>=', utc(windowStart))
      .executeTakeFirstOrThrow();
    const known_ = known.get(-v.itemId) as string;
    const smites = Number(n) >= 1 || isSevereUnderRating(v.answer, known_, settings.severeDistance);
    // Only a failed skill check's smite can be blocked: an Acolyte's wrong-answer smite and every smite the main app
    // writes (a moderator's, the abuse scan's) never pass through here.
    const shielded =
      smites &&
      (await spendShield(trx, { playerId: v.playerId, rank: rankOf.get(v.playerId) ?? '', now }));
    const consequence = shielded ? 'shielded' : smites ? 'smite' : 'warning';

    await trx
      .updateTable('KnightsVote')
      .set({ consequence })
      .where('itemId', '=', v.itemId)
      .where('playerId', '=', v.playerId)
      .where('createdAt', '=', utc(v.createdAt))
      .execute();
    let active = await activeSmiteCount(trx, v.playerId);
    if (smites && !shielded) {
      active = await issueSmite(trx, { playerId: v.playerId, reason: SMITE_REASON, now });
      if (active >= SMITES.max) resetFor.add(v.playerId);
    }
    outcomes.push({
      playerId: v.playerId,
      verdict: v.verdict,
      consequence,
      smites: active,
    });
  }

  return { outcomes, xp: paid.xp, resetFor: [...resetFor], retired: [...retiredChecks] };
}

/** Stored as `cleansedReason` on a smite lifted because the check that cost it was retired as unreliable. */
export const PARDON_REASON = 'Skill check retired';

/**
 * Lifts the still-active smites the given checks cost: a check retired as unreliable should not keep costing hearts. A
 * smite is matched to its check through the vote that cost it, which was settled at the moment the smite was written. Runs
 * in its own transaction after the grading one commits, since it locks other players than the ones graded, in id order.
 * Never throws: the grading has committed, so a failure is logged and the smites stay, to lapse as any smite does. Safe to
 * call again for the same checks: a smite already pardoned is not lifted twice, nor replaced by another check's.
 */
export async function pardonSmitesOf(
  db: Kysely<DB>,
  checkIds: number[],
  now: Date
): Promise<number> {
  if (checkIds.length === 0) return 0;
  try {
    const cancelled = await pardonInTransaction(db, checkIds, now);
    let pardoned = 0;
    for (const [checkId, smitesCancelled] of cancelled) {
      pardoned += smitesCancelled;
      void logToAxiom({
        type: 'info',
        name: 'knights-smites-pardoned',
        payload: { checkId, smitesCancelled },
      });
    }
    metrics.smitesPardoned(pardoned);
    return pardoned;
  } catch (error) {
    void logToAxiom({
      type: 'error',
      name: 'knights-smite-pardon-failed',
      message: (error as Error).message,
      payload: { checkIds },
    });
    return 0;
  }
}

/** Smites lifted, per check. */
function pardonInTransaction(
  db: Kysely<DB>,
  checkIds: number[],
  now: Date
): Promise<Map<number, number>> {
  return db.transaction().execute(async (trx) => {
    const costly = await trx
      .selectFrom('KnightsVote as v')
      .innerJoin('KnightsReferenceImage as r', (join) =>
        join.on(sql<SqlBool>`-"r"."id" = v."itemId"`)
      )
      .select(['v.itemId', 'v.playerId', 'v.settledAt'])
      .where(
        'v.itemId',
        'in',
        checkIds.map((id) => -id)
      )
      .where('v.consequence', '=', 'smite')
      .where('v.settledAt', 'is not', null)
      .where(sql<SqlBool>`v."createdAt" >= "r"."harvestedAt"`)
      .orderBy('v.playerId', 'asc')
      .execute();
    const cancelled = new Map(checkIds.map((id) => [id, 0]));
    if (costly.length > 0) {
      await trx
        .selectFrom('NewOrderPlayer')
        .select('userId')
        .where('userId', 'in', [...new Set(costly.map((v) => v.playerId))])
        .orderBy('userId', 'asc')
        .forUpdate()
        .execute();
      // A smite is matched to its vote by player and moment, and two checks graded together write two smites at the same
      // moment. So each moment lifts no more smites than its votes on retired mod-confirmed checks, less those already
      // pardoned: a repeat call lifts nothing, and a smite from a check still serving stays.
      const moments = new Map<string, { playerId: number; at: Date; checks: number[] }>();
      for (const v of costly) {
        const at = v.settledAt as Date;
        const key = `${v.playerId}:${at.getTime()}`;
        const moment = moments.get(key) ?? { playerId: v.playerId, at, checks: [] };
        moment.checks.push(-v.itemId);
        moments.set(key, moment);
      }
      for (const { playerId, at, checks } of moments.values()) {
        const { entitled } = await trx
          .selectFrom('KnightsVote as v')
          .innerJoin('KnightsReferenceImage as r', (join) =>
            join.on(sql<SqlBool>`-"r"."id" = v."itemId"`)
          )
          .select((eb) => eb.fn.countAll<string>().as('entitled'))
          .where('v.playerId', '=', playerId)
          .where('v.settledAt', '=', utc(at))
          .where('v.consequence', '=', 'smite')
          .where('r.source', '=', REFERENCE_SOURCE.inquisitor)
          .where('r.status', '=', REFERENCE_STATUS.retired)
          .executeTakeFirstOrThrow();
        const { done } = await trx
          .selectFrom('NewOrderSmite')
          .select((eb) => eb.fn.countAll<string>().as('done'))
          .where('targetPlayerId', '=', playerId)
          .where('reason', '=', SMITE_REASON)
          .where('createdAt', '=', utc(at))
          .where('cleansedReason', '=', PARDON_REASON)
          .executeTakeFirstOrThrow();
        const owed = Math.min(checks.length, Number(entitled) - Number(done));
        if (owed <= 0) continue;
        const lifted = await trx
          .updateTable('NewOrderSmite')
          .set({ cleansedAt: utc(now), cleansedReason: PARDON_REASON })
          .where(
            'id',
            'in',
            trx
              .selectFrom('NewOrderSmite')
              .select('id')
              .where('targetPlayerId', '=', playerId)
              .where('reason', '=', SMITE_REASON)
              .where('createdAt', '=', utc(at))
              .where('cleansedAt', 'is', null)
              .orderBy('id', 'asc')
              .limit(owed)
          )
          .executeTakeFirst();
        const n = Number(lifted.numUpdatedRows);
        for (const check of checks.slice(0, n))
          cancelled.set(check, (cancelled.get(check) ?? 0) + 1);
      }
    }
    return cancelled;
  });
}

/** The players who still hold `SMITES.max` active smites, after a pardon may have lifted some. */
export async function stillAtLimit(db: Kysely<DB>, playerIds: number[]): Promise<number[]> {
  const kept: number[] = [];
  for (const playerId of playerIds)
    if ((await activeSmiteCount(db, playerId)) >= SMITES.max) kept.push(playerId);
  return kept;
}

/**
 * Sweeps the hidden checks still pending once they have waited `settleDelayMinutes`. A check answered through the play page is
 * graded in its own request (`answerHiddenCheck` with `grade`); this catches the rest, such as checks answered before that
 * shipped.
 */
export async function settleHiddenChecks(
  db: Kysely<DB>,
  deps: ResetDeps & {
    now: Date;
    settings: HiddenCheckSettings;
    mirrorXp?: XpMirror;
    limit?: number;
  }
): Promise<{ graded: number; failed: number; resets: number }> {
  const { now, settings } = deps;
  const cutoff = new Date(now.getTime() - settings.settleDelayMinutes * 60_000);

  const { outcomes, xp, resetFor, retired } = await db.transaction().execute(async (trx) => {
    const due: Due[] = await trx
      .selectFrom('KnightsVote')
      .select(['itemId', 'playerId', 'verdict', 'gold', 'createdAt', 'answer'])
      .where('itemId', '<', 0)
      .where('settledAt', 'is', null)
      .where('verdict', '=', 'pending')
      .where('createdAt', '<=', utc(cutoff))
      .orderBy('playerId', 'asc')
      .orderBy('createdAt', 'asc')
      .limit(deps.limit ?? 200)
      .forUpdate()
      .execute();
    return gradeHiddenVotes(trx, due, { now, settings });
  });

  for (const outcome of outcomes) metrics.hiddenCheckGraded(outcome.verdict);
  await mirrorXp(deps.mirrorXp, xp);
  let resets = 0;
  // Pardon first: a smite lifted here may take a player back under the limit, and a reset cannot be undone.
  const pardoned = await pardonSmitesOf(db, retired, now);
  for (const playerId of pardoned > 0 ? await stillAtLimit(db, resetFor) : resetFor)
    if (await resetNow(playerId, deps)) resets++;
  return {
    graded: outcomes.length,
    failed: outcomes.filter((o) => o.verdict === 'failed').length,
    resets,
  };
}
