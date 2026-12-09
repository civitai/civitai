import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { refreshLineCache } from '~/server/events/tree-farm/line.service';

/**
 * After a ship or a stage, viewers re-read the line as soon as the push reaches them. The shared read
 * is rewritten before that push, and the push carries the count that read saw. Redis is the boundary.
 */

const LINE = { trees: [], treesShipped: 42 };
const written = () =>
  redisMock.redis.packed.set.mock.calls
    .filter(([key]) => String(key).endsWith(':line:view'))
    .map(([, entry]) => (entry as { data: unknown }).data);

beforeEach(() => {
  redisMock.redis.packed.set.mockClear();
});

describe('refreshLineCache', () => {
  it('writes the fresh line to the shared read and pushes its count', async () => {
    const send = vi.fn();
    const openRungs = vi.fn(async () => []);
    await refreshLineCache({ shipped: [7], read: async () => LINE as never, send, openRungs });
    expect(written()).toEqual([LINE]);
    expect(send.mock.calls).toEqual([[42, false, [7]]]);
    // A rung the ship reached opens now, not on the next boards run.
    expect(openRungs.mock.calls).toEqual([[42]]);
  });

  // Viewers still re-read the trees; they only miss the pushed count. The old line is marked stale,
  // so the next read refills it rather than serving it.
  it('marks the shared read stale and still pushes, with no count, when the line cannot be read', async () => {
    redisMock.redis.packed.get.mockResolvedValueOnce({ data: LINE, cachedAt: 1 } as never);
    const send = vi.fn();
    const openRungs = vi.fn(async () => []);
    await refreshLineCache({
      read: async () => Promise.reject(new Error('db down')),
      send,
      openRungs,
    });
    expect(
      redisMock.redis.packed.set.mock.calls
        .filter(([key]) => String(key).endsWith(':line:view'))
        .map(([, entry]) => (entry as { cachedAt: number }).cachedAt)
    ).toEqual([0]);
    // No shipped trees named (a preview reset): viewers re-read the shipped list.
    expect(send.mock.calls).toEqual([[null, false, null]]);
    expect(openRungs).not.toHaveBeenCalled();
  });
});
