import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type { openRungsIfReached } from '~/server/events/tree-farm/boards.service';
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
    const openRungs = vi.fn<typeof openRungsIfReached>(async () => []);
    let readAt = 0;
    const read = async () => {
      readAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      return LINE as never;
    };
    await refreshLineCache({ shipped: [7], read, send, openRungs });
    expect(written()).toEqual([LINE]);
    expect(send.mock.calls).toEqual([[42, false, [7]]]);
    expect(openRungs.mock.calls.map(([count]) => count)).toEqual([42]);
    // Judged at a time no later than the read, so a count read before the start is gated as preview.
    expect(Number(openRungs.mock.calls[0][1])).toBeLessThanOrEqual(readAt);
  });

  // Viewers still re-read the trees; they only miss the pushed count. The old line is marked stale,
  // so the next read refills it rather than serving it.
  it('marks the shared read stale and still pushes, with no count, when the line cannot be read', async () => {
    redisMock.redis.packed.get.mockResolvedValueOnce({ data: LINE, cachedAt: 1 } as never);
    const send = vi.fn();
    const openRungs = vi.fn<typeof openRungsIfReached>(async () => []);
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

  it('logs a failed rung open and still resolves', async () => {
    loggingMock.logToAxiom.mockClear();
    const send = vi.fn();
    const openRungs = vi.fn<typeof openRungsIfReached>(async () => {
      throw new Error('rungs down');
    });
    await refreshLineCache({ read: async () => LINE as never, send, openRungs });
    expect(send.mock.calls).toEqual([[42, false, null]]);
    await vi.waitFor(() =>
      expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'tree-farm-rung-on-ship' })
      )
    );
  });
});
