import type { Kysely } from 'kysely';
import { MOD_TAG_REVIEW_SOURCE, readWithoutJit, REPORT_REVIEW_SOURCE } from '@civitai/db/knights';
import type { DB } from '@civitai/db-schema/kysely';
import { mirrorXp, type XpMirror } from '../progression/legacy-exp';
import { closeOpenYesNoItem } from './close';
import { playableItems } from './items';

export type SweepResult = { unplayable: number; stale: number; failed: number };

/**
 * Closes questions that can no longer reach a consensus on their own, with no outcome (their votes are `inconclusive`, as a
 * rating item closed without a verdict leaves them): gold dropped, XP stays, labels already written stay. A question is closed when its
 * image is no longer shown or its axis is switched off, answered or not, or when it was answered but nobody has answered it since for
 * `maxAgeDays`. An unanswered question is never closed for its age, so a large import is not retired for being waited on. Only players'
 * questions are swept, and not the content checks on reported images (`advanceReportCases` closes those).
 *
 * It walks every open question in id order, a page at a time, within a time budget. A question that cannot be closed is
 * counted and stepped over, so a few of them cannot hold back the rest; the closes in one run are capped by `limit`.
 */
export async function closeStrandedYesNo(
  db: Kysely<DB>,
  {
    now,
    maxAgeDays,
    limit = 200,
    pageSize = 500,
    budgetMs = 20_000,
    mirror,
  }: {
    now: Date;
    maxAgeDays: number;
    limit?: number;
    pageSize?: number;
    budgetMs?: number;
    mirror?: XpMirror;
  }
): Promise<SweepResult> {
  const staleBefore = now.getTime() - maxAgeDays * 86_400_000;
  const deadline = Date.now() + budgetMs;
  const result: SweepResult = { unplayable: 0, stale: 0, failed: 0 };
  let closed = 0;
  let after = 0;

  while (closed < limit && Date.now() < deadline) {
    const page = await db
      .selectFrom('KnightsQueueItem')
      .select(['id', 'updatedAt', 'source', 'voteCount'])
      .where('status', '=', 'Open')
      .where('audience', '=', 'players')
      .where('source', '<>', REPORT_REVIEW_SOURCE)
      .where('id', '>', after)
      .orderBy('id', 'asc')
      .limit(pageSize)
      .execute();
    if (page.length === 0) break;
    after = page[page.length - 1].id;

    const playable = new Set<number>();
    for (const tagReview of [false, true]) {
      const ids = page
        .filter((p) => (p.source === MOD_TAG_REVIEW_SOURCE) === tagReview)
        .map((p) => p.id);
      if (ids.length === 0) continue;
      for (const r of await readWithoutJit(db, (trx) =>
        playableItems(trx, { forSweeps: true, tagReview })
          .select('i.id')
          .where('i.id', 'in', ids)
          .execute()
      ))
        playable.add(r.id);
    }

    for (const item of page) {
      if (closed >= limit) break;
      const reason = !playable.has(item.id)
        ? 'unplayable'
        : item.voteCount > 0 && item.updatedAt.getTime() < staleBefore
        ? 'stale'
        : null;
      if (!reason) continue;
      try {
        const xp = await closeOpenYesNoItem(db, item.id, reason, now);
        if (xp) {
          result[reason]++;
          closed++;
          await mirrorXp(mirror, xp);
        }
      } catch (error) {
        result.failed++;
        console.error('knights: could not close a stranded yes/no question, it will be retried', {
          itemId: item.id,
          error,
        });
      }
    }
  }
  return result;
}
