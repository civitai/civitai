import { getImageIdsThatMayLeaveSite } from '~/server/common/image-visibility';
import { dbWrite } from '~/server/db/client';
import { incrementOperationSpent } from '~/server/games/daily-challenge/challenge-helpers';
import type { JudgingConfig } from '~/server/games/daily-challenge/daily-challenge.utils';
import type { Score } from '~/server/games/daily-challenge/daily-challenge-scoring';
import {
  estimateBuzzCost,
  generateWinners,
} from '~/server/games/daily-challenge/generative-content';
import { logToAxiom } from '~/server/logging/client';

type Placement = { userId: number; position: number; reason: string | null };
type RecapEntry = {
  userId: number;
  imageId: number;
  username: string;
  summary: string;
  score: Score;
};

/**
 * The published recap, always written after the final sendable filter: about exactly `final`, from
 * a pool holding only entries that may still leave the site, so the writer never sees a withheld
 * entry. The pool read fails closed (it throws, before any winner row). A failed generation stores
 * no recap.
 */
export async function writeFinalRecap({
  challengeId,
  theme,
  config,
  final,
  entries,
}: {
  challengeId: number;
  theme: string;
  config: JudgingConfig;
  final: Placement[];
  /** Entries the recap may draw on; every final placement's entry must be among them. */
  entries: RecapEntry[];
}): Promise<{ process?: string; outcome?: string }> {
  if (!final.length) return {};
  const sendable = await getImageIdsThatMayLeaveSite(
    dbWrite,
    entries.map((entry) => entry.imageId)
  );
  const pool = entries.filter((entry) => sendable.has(entry.imageId));
  const byUser = new Map(pool.map((entry) => [entry.userId, entry]));
  try {
    const generated = await generateWinners({
      theme,
      entries: pool.map((entry) => ({
        creator: entry.username,
        creatorId: entry.userId,
        summary: entry.summary,
        score: entry.score,
      })),
      decidedWinners: final.map((placement) => ({
        creatorId: placement.userId,
        creator: byUser.get(placement.userId)?.username ?? 'unknown',
        place: placement.position,
        reason: placement.reason ?? 'Next sendable entrant in rank order',
      })),
      config,
    });
    const cost = Math.ceil(estimateBuzzCost(generated.model, generated.usage));
    if (cost > 0) await incrementOperationSpent(challengeId, cost);
    return { process: generated.process, outcome: generated.outcome };
  } catch (error) {
    logToAxiom({
      type: 'warning',
      name: 'challenge-final-recap-failed',
      challengeId,
      message: `The recap for the final placements could not be written; none is stored: challenge=${challengeId}`,
      payload: { error: (error as Error)?.message },
    });
    return {};
  }
}
