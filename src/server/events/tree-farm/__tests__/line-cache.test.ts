import { beforeEach, describe, expect, it, vi } from 'vitest';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { bustLineCache } from '~/server/events/tree-farm/line.service';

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

describe('bustLineCache', () => {
  it('writes the fresh line to the shared read and pushes its count', async () => {
    const send = vi.fn();
    await bustLineCache(async () => LINE as never, send);
    expect(written()).toEqual([LINE]);
    expect(send.mock.calls).toEqual([[42]]);
  });

  // Viewers still re-read the trees; they only miss the pushed count.
  it('still pushes, with no count, when the line cannot be read', async () => {
    const send = vi.fn();
    await bustLineCache(async () => Promise.reject(new Error('db down')), send);
    expect(written()).toEqual([]);
    expect(send.mock.calls).toEqual([[null]]);
  });
});
