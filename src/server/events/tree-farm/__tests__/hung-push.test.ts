import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BREAKER_COOL_OFF_MS,
  createHungPusher,
  HUNG_WINDOW_MS,
  MAX_HANGS_PER_PUSH,
  MAX_PUSHES_PER_WINDOW,
  MAX_QUEUED_HANGS,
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

  it('sends up to the per-window cap at once and carries the rest into the next window', async () => {
    const p = pusher();
    const perWindow = MAX_HANGS_PER_PUSH * MAX_PUSHES_PER_WINDOW;
    for (let id = 0; id <= perWindow; id++) p.add(hang(id));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send).toHaveBeenCalledTimes(MAX_PUSHES_PER_WINDOW);
    expect(p.pending()).toBe(1);
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send.mock.calls[MAX_PUSHES_PER_WINDOW]).toEqual([hang(perWindow)]);
  });

  it('refuses a hang past the queue cap and keeps the queue at the cap', async () => {
    const p = pusher();
    for (let id = 0; id < MAX_QUEUED_HANGS; id++) expect(p.add(hang(id))).toBe(true);
    expect(p.add(hang(MAX_QUEUED_HANGS))).toBe(false);
    expect(p.pending()).toBe(MAX_QUEUED_HANGS);
  });

  it('sends a hang that arrives while a send is in flight once that send ends', async () => {
    let finish: (value?: unknown) => void = () => undefined;
    const p = pusher(vi.fn(() => new Promise((resolve) => (finish = resolve))));
    p.add(hang(1));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    p.add(hang(2));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS * 3);
    expect(p.send).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.send.mock.calls).toEqual([[hang(1)], [hang(2)]]);
  });

  it('opens after two failed sends in a row and drops the hangs it still holds', async () => {
    const p = pusher(vi.fn(async () => Promise.reject(new Error('signals down'))));
    const held = 10;
    for (let id = 0; id < MAX_HANGS_PER_PUSH * MAX_PUSHES_PER_WINDOW + held; id++) p.add(hang(id));
    await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    expect(p.isOpen()).toBe(true);
    expect(p.pending()).toBe(0);
    expect(p.add(hang(1))).toBe(false);
    await vi.advanceTimersByTimeAsync(BREAKER_COOL_OFF_MS);
    expect(p.send).toHaveBeenCalledTimes(MAX_PUSHES_PER_WINDOW);
    expect(p.add(hang(2))).toBe(true);
  });

  it('opens after four failures inside one cool-off, though none came in a row', async () => {
    let n = 0;
    const p = pusher(
      vi.fn(async () => (n++ % 2 ? undefined : Promise.reject(new Error('signals flaky'))))
    );
    for (let window = 0; window < 7; window++) {
      expect(p.isOpen()).toBe(false);
      p.add(hang(window));
      await vi.advanceTimersByTimeAsync(HUNG_WINDOW_MS);
    }
    expect(p.isOpen()).toBe(true);
  });
});
