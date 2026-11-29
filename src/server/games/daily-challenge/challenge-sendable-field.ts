import type { RankableEntry } from '~/server/games/daily-challenge/challenge-judging-engine';
import { logToAxiom } from '~/server/logging/client';

/**
 * Refuses a close where withheld entries leave fewer than two entrants that may be sent: the
 * remainder would otherwise win by default. The challenge stays for a later close.
 */
export function refuseIfWithheldDecides(
  engine: string,
  challengeId: number,
  field: RankableEntry[],
  sendable: RankableEntry[]
) {
  if (sendable.length === field.length) return;
  if (new Set(sendable.map((entry) => entry.userId)).size >= 2) return;
  refuseClose(
    engine,
    challengeId,
    field.length,
    sendable.length,
    'fewer than two entrants may be sent'
  );
}

/** Logs a refused close, one line each, so a challenge that keeps refusing can be found. */
export function refuseClose(
  engine: string,
  challengeId: number,
  field: number,
  sendable: number,
  why: string
): never {
  logToAxiom({
    type: 'warning',
    name: 'challenge-close-refused',
    challengeId,
    engine,
    field,
    message: why,
    payload: { sendable },
  });
  throw new Error(
    `${engine} close refused: ${why}, field unmeasured (withheld ${field - sendable} of ${field})`
  );
}
