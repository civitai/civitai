import type { Kysely } from 'kysely';
import type { DB } from '@civitai/db-schema/kysely';
import { voteLock, type VoteLimit } from '../queue/vote-rate';
import type { Pause, VoteGate } from './gate';

type LockoutDeps<G extends keyof VoteGate> = {
  gate: Pick<VoteGate, G>;
  limits: { load: () => Promise<readonly VoteLimit[]> };
};

/**
 * When a player may vote again and the window that set it, or null: the latest of the Redis cooldown, what the ledger says
 * and `floor` (the pause a refusal gave, with its window when it knew it). The play page, the feed and every pace refusal
 * answer this, so they show one countdown and name one limit.
 *
 * It writes: an end past the running cooldown is frozen into it (`gate.freeze`), so the countdown never moves later during
 * a pause, however many refused votes arrive. A frozen end is fixed both ways: raising the limits does not release a
 * player already paused (as a running Redis cooldown never did); new limits apply to pauses that have not started.
 */
export async function votePause(
  db: Kysely<DB>,
  userId: number,
  now: Date,
  { gate, limits }: LockoutDeps<'cooldown' | 'freeze'>,
  floor: Pause | null = null
): Promise<Pause | null> {
  const [cooldown, ledger] = await Promise.all([
    gate.cooldown(userId, now),
    limits.load().then((live) => voteLock(db, userId, now, live)),
  ]);
  const later = (latest: Pause | null, next: Pause | null) =>
    next && (!latest || next.until.getTime() > latest.until.getTime()) ? next : latest;
  const end = [ledger, floor].reduce<Pause | null>(later, cooldown);
  if (!end || (cooldown && end.until.getTime() <= cooldown.until.getTime())) return end;
  return gate.freeze(userId, now, end);
}

/**
 * The pause a vote that tripped a Redis window answers: the ledger's, which dates it from the vote that filled the window,
 * so a trip ends when a ledger refusal would. `tripped` is the gate's end, kept when the ledger has none.
 */
export async function trippedPause(
  db: Kysely<DB>,
  userId: number,
  now: Date,
  { gate, limits }: LockoutDeps<'freeze' | 'trim'>,
  tripped: Pause
): Promise<Pause> {
  const ledger = await voteLock(db, userId, now, await limits.load());
  if (!ledger) return tripped;
  return ledger.until.getTime() < tripped.until.getTime()
    ? gate.trim(userId, now, ledger)
    : gate.freeze(userId, now, ledger);
}
