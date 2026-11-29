import { incrementOperationSpent } from '~/server/games/daily-challenge/challenge-helpers';
import type { JudgingConfig } from '~/server/games/daily-challenge/daily-challenge.utils';
import type { Score } from '~/server/games/daily-challenge/daily-challenge-scoring';
import {
  estimateBuzzCost,
  generateWinners,
} from '~/server/games/daily-challenge/generative-content';
import { logToAxiom } from '~/server/logging/client';

type Placement = { userId: number; position: number; reason: string | null };
type RecapEntry = { userId: number; username: string; summary: string; score: Score };
type Recap = { process?: string; outcome?: string };

const samePlacements = (a: Placement[], b: Placement[]) =>
  a.length === b.length &&
  a.every((entry, i) => entry.userId === b[i].userId && entry.position === b[i].position);

/**
 * The public recap for the placements that are actually written. When the sendable filter moved
 * or dropped a place after `written` was generated, a fresh recap is written about exactly the
 * final placements; if that fails, there is no recap rather than one naming a withheld creator.
 */
export async function recapForFinalPlacements({
  challengeId,
  theme,
  config,
  written,
  recapped,
  final,
  entries,
}: {
  challengeId: number;
  theme: string;
  config: JudgingConfig;
  written: Recap;
  /** The placements `written` describes. */
  recapped: Placement[];
  final: Placement[];
  /** Entries the recap may draw on; every final placement's entry must be among them. */
  entries: RecapEntry[];
}): Promise<Recap> {
  if (samePlacements(recapped, final)) return written;
  if (!final.length) return {};
  const byUser = new Map(entries.map((entry) => [entry.userId, entry]));
  try {
    const generated = await generateWinners({
      theme,
      entries: entries.map((entry) => ({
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
