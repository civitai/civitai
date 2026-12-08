import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BREAKER_COOL_OFF_MS,
  createHungPusher,
  HUNG_WINDOW_MS,
  MAX_HANGS_PER_PUSH,
} from '~/server/events/tree-farm/hung-push';
import type { TreeFarmHungPush } from '~/shared/utils/tree-farm-live';

/** The hang pusher batches one window's hangs into one signals send, behind its own breaker. */

const hang = (id: number): TreeFarmHungPush => ({
  event: 'treefarm2026',
  treeId: 1,
  ornaments: id,
  full: false,
  shipsAt: null,
  placement: { id } as TreeFarmHungPush['placement'],
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const pusher = (send = vi.fn<(data: unknown) => Promise<unknown>>(async () => undefined)) => ({
  send,
  ...createHungPusher({ send }),
});

describe('createHungPusher', () => {
  it('sends one window of hangs as one batched push', async () => {
    const p = pusher();
    for (const id of [1, 2, 3]) p.add(hang(id));
    expect(p.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send.mock.calls).toEqual([[{ event: 'treefarm2026', hangs: [1, 2, 3].map(hang) }]]);
  });

  // A client from before the batch shape reads only the single one; at low traffic it keeps working.
  it('sends a window holding one hang in the single shape', async () => {
    const p = pusher();
    p.add(hang(1));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send.mock.calls).toEqual([[hang(1)]]);
  });

  it('carries the hangs over the per-push cap into the next window', async () => {
    const p = pusher();
    for (let id = 0; id < MAX_HANGS_PER_PUSH + 1; id++) p.add(hang(id));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send).toHaveBeenCalledTimes(1);
    expect(p.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send.mock.calls[1]).toEqual([hang(MAX_HANGS_PER_PUSH)]);
  });

  it('opens after two failed sends in a row, drops what it holds, and takes hangs again after the cool-off', async () => {
    const p = pusher(vi.fn(async () => Promise.reject(new Error('signals down'))));
    p.add(hang(1));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.isOpen()).toBe(false);
    p.add(hang(2));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.isOpen()).toBe(true);
    expect(p.add(hang(3))).toBe(false);
    expect(p.pending()).toBe(0);
    await vi.advanceTimersByTimeAsync(BREAKER_COOL_OFF_MS);
    expect(p.send).toHaveBeenCalledTimes(2);
    expect(p.add(hang(4))).toBe(true);
  });
});
