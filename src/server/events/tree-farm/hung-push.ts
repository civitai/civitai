import { logToAxiom } from '~/server/logging/client';
import type { TreeFarmHungBatchPush, TreeFarmHungPush } from '~/shared/utils/tree-farm-live';

// Hangs inside one window go out batched: every hang is on the same line topic, so this turns one
// signals POST per hang into one per window per server, or up to MAX_PUSHES_PER_WINDOW at a burst.
export const HUNG_WINDOW_MS = 1_000;
// Most hangs one push carries, and most pushes one window sends at once; the rest wait for the
// next window, which starts when this one's sends finish.
export const MAX_HANGS_PER_PUSH = 50;
export const MAX_PUSHES_PER_WINDOW = 4;
// Most hangs one server holds. Past it a hang is not pushed; viewers see it on their next read.
export const MAX_QUEUED_HANGS = 2_000;
// A load-shed for this pusher only, as in events/points/push.ts: it stops pushing on this server
// for BREAKER_COOL_OFF_MS after FAILURES_TO_OPEN failures in a row, or FAILURES_PER_COOL_OFF within
// one cool-off.
export const FAILURES_TO_OPEN = 2;
export const FAILURES_PER_COOL_OFF = 4;
export const BREAKER_COOL_OFF_MS = 60_000;

type HungPushDeps = {
  /** Resolves once signals took the push; rejects when it did not. */
  send: (data: TreeFarmHungPush | TreeFarmHungBatchPush) => Promise<unknown>;
};

/**
 * Queues hangs in memory and sends each window's as one push. A window holding one hang sends the
 * single shape, so a client from before the batch shape still gets it at low traffic. A failed push
 * is dropped, not retried: viewers catch up on their next read.
 */
export function createHungPusher(deps: HungPushDeps) {
  let queue: TreeFarmHungPush[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushing: Promise<void> | undefined;
  let failuresInARow = 0;
  let failureTimes: number[] = [];
  let openUntil = 0;
  let capLogged = false;

  const isOpen = () => Date.now() < openUntil;

  function schedule() {
    if (timer || flushing || !queue.length) return;
    timer = setTimeout(() => void flush(), HUNG_WINDOW_MS);
    timer.unref?.();
  }

  /** False when the hang was not queued: the breaker is open or the queue is full. */
  function add(push: TreeFarmHungPush) {
    if (isOpen()) return false;
    if (queue.length >= MAX_QUEUED_HANGS) {
      if (!capLogged) log('warning', { message: 'hang queue at cap, hangs not pushed' });
      capLogged = true;
      return false;
    }
    queue.push(push);
    schedule();
    return true;
  }

  function recordFailure() {
    const now = Date.now();
    failureTimes = failureTimes.filter((t) => now - t < BREAKER_COOL_OFF_MS);
    failureTimes.push(now);
    if (++failuresInARow < FAILURES_TO_OPEN && failureTimes.length < FAILURES_PER_COOL_OFF) return;
    openUntil = now + BREAKER_COOL_OFF_MS;
    failuresInARow = 0;
    failureTimes = [];
    // Dropped, not kept: a signals outage must not grow the queue.
    queue = [];
    log('warning', { message: 'signals sends failed, hang pushes paused' });
  }

  async function sendOne(hangs: TreeFarmHungPush[]) {
    const data: TreeFarmHungPush | TreeFarmHungBatchPush =
      hangs.length === 1 ? hangs[0] : { event: hangs[0].event, hangs };
    try {
      await deps.send(data);
      failuresInARow = 0;
      capLogged = false;
    } catch (error) {
      log('warning', { message: (error as Error).message, dropped: hangs.length });
      // A send still in flight when the breaker opened must not open it again.
      if (!isOpen()) recordFailure();
    }
  }

  async function flushOnce() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const pushes: TreeFarmHungPush[][] = [];
    while (queue.length && pushes.length < MAX_PUSHES_PER_WINDOW)
      pushes.push(queue.splice(0, MAX_HANGS_PER_PUSH));
    await Promise.all(pushes.map(sendOne));
  }

  function flush() {
    flushing ??= flushOnce().finally(() => {
      flushing = undefined;
      schedule();
    });
    return flushing;
  }

  return { add, flush, pending: () => queue.length, isOpen };
}

const log = (type: 'warning', payload: Record<string, unknown>) =>
  logToAxiom({ name: 'treefarm.live', type, message: String(payload.message), payload });
