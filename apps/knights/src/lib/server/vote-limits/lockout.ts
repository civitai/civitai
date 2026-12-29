import type { Pause } from '../queue/vote-rate';
import type { VoteGate } from './gate';

/**
 * The pause a player is in, or null. Only a refused vote starts one, and a refused vote leaves no ledger row, so the Redis
 * cooldown is its one record. `refused` is the pause the ledger check just refused a vote with: it is frozen into the
 * cooldown, unless the same window's pause already runs, so late refusals never push the countdown back.
 */
export async function votePause(
  userId: number,
  now: Date,
  gate: Pick<VoteGate, 'cooldown' | 'freeze'>,
  refused: Pause | null = null
): Promise<Pause | null> {
  const running = await gate.cooldown(userId, now);
  if (!refused) return running;
  if (
    running &&
    (running.windowSeconds === refused.windowSeconds || running.until >= refused.until)
  )
    return running;
  return gate.freeze(userId, now, refused);
}
