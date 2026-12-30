import type { Pause } from '../queue/vote-rate';
import type { VoteGate } from './gate';

/**
 * The pause a player is in, or null. Only a refused vote starts one, and a refused vote leaves no ledger row, so the Redis
 * cooldown is its one record. `refused` is the pause the ledger check just refused a vote with, frozen into the cooldown.
 */
export const votePause = (
  userId: number,
  now: Date,
  gate: Pick<VoteGate, 'cooldown' | 'freeze'>,
  refused: Pause | null = null
): Promise<Pause | null> =>
  refused ? gate.freeze(userId, now, refused) : gate.cooldown(userId, now);
