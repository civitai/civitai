import { describe, it, expect, vi, beforeEach } from 'vitest';

// rate-limiting.createLimiter keeps the download and chat limiters' per-user counts on the
// cache client. Two contracts matter operationally:
//   (a) it must FAIL OPEN on any error/timeout (serve, don't throw / don't block) — a wedged
//       half-open otherwise 429/500s every download for the pod's lifetime;
//   (b) the counting semantics (GET+TTL in one MULTI, seeded from `fetchCount`).
//
// We mock the redis client module so no real connection is constructed. The
// fail-open logger is mocked to assert it fires (and to keep Axiom out of the test).

// vi.mock factories are hoisted above the imports, so any value they reference must
// be created with vi.hoisted (also hoisted) — not a plain top-level const.
const { failOpenSpy, guardCall, redis } = vi.hoisted(() => ({
  failOpenSpy: vi.fn(),
  guardCall: vi.fn((_fn: string, op: () => Promise<unknown>, _opts?: { deadlineMs?: number }) =>
    op()
  ),
  redis: {
    set: vi.fn(),
    exists: vi.fn(),
    incrBy: vi.fn(),
    multi: vi.fn(),
  },
}));

vi.mock('~/server/redis/fail-open-log', () => ({
  logSysRedisFailOpen: (...args: unknown[]) => failOpenSpy(...args),
}));

// The cluster guard (deadline + breaker) runs the op as-is, so a rejecting mock propagates;
// it is a spy so the deadline each cache command is given can be asserted.
vi.mock('~/server/redis/cluster-cache-guard', () => ({
  clusterCacheGuard: { call: guardCall },
}));

vi.mock('~/server/redis/client', () => ({ redis, REDIS_KEYS: {} }));

import { createLimiter } from '../rate-limiting';

// Build a chainable multi() mock whose exec() resolves to `results` (or rejects).
function makeMulti(execResult: unknown) {
  const pipeline: Record<string, unknown> = {};
  for (const m of ['get', 'ttl']) pipeline[m] = vi.fn(() => pipeline);
  pipeline.exec = vi.fn(() =>
    execResult instanceof Error ? Promise.reject(execResult) : Promise.resolve(execResult)
  );
  return pipeline;
}

beforeEach(() => {
  vi.clearAllMocks();
  redis.set.mockResolvedValue(undefined);
});

function buildLimiter({
  fetchCount = vi.fn().mockResolvedValue(0),
  fetchOnUnknown,
}: { fetchCount?: ReturnType<typeof vi.fn>; fetchOnUnknown?: boolean } = {}) {
  return {
    fetchCount,
    limiter: createLimiter({ counterKey: 'download:count' as never, fetchCount, fetchOnUnknown }),
  };
}

describe('createLimiter — getCount', () => {
  it('reads the count and its TTL in one MULTI', async () => {
    redis.multi.mockReturnValueOnce(makeMulti(['7', 3600]));
    const { limiter, fetchCount } = buildLimiter();
    await expect(limiter.getCount('42')).resolves.toBe(7);
    expect(fetchCount).not.toHaveBeenCalled();
  });

  it('repopulates a count with no TTL from fetchCount, with the refetch TTL', async () => {
    redis.multi.mockReturnValueOnce(makeMulti(['7', -1]));
    const { limiter, fetchCount } = buildLimiter({ fetchCount: vi.fn().mockResolvedValue(12) });
    await expect(limiter.getCount('42')).resolves.toBe(12);
    expect(fetchCount).toHaveBeenCalledWith('42');
    expect(redis.set).toHaveBeenCalledWith('download:count:42', 12, { EX: 3600 });
  });

  it('a missing count is undefined without fetchOnUnknown, and nothing is fetched', async () => {
    redis.multi.mockReturnValueOnce(makeMulti([null, -2]));
    const { limiter, fetchCount } = buildLimiter();
    await expect(limiter.getCount('42')).resolves.toBeUndefined();
    expect(fetchCount).not.toHaveBeenCalled();
  });

  it('a missing count is seeded from fetchCount with fetchOnUnknown', async () => {
    redis.multi.mockReturnValueOnce(makeMulti([null, -2]));
    const { limiter } = buildLimiter({
      fetchCount: vi.fn().mockResolvedValue(9),
      fetchOnUnknown: true,
    });
    await expect(limiter.getCount('42')).resolves.toBe(9);
    expect(redis.set).toHaveBeenCalledWith('download:count:42', 9, { EX: 3600 });
  });

  it('fails OPEN with a log when the read rejects', async () => {
    redis.multi.mockReturnValueOnce(makeMulti(new Error('cache down')));
    const { limiter } = buildLimiter();
    await expect(limiter.getCount('42')).resolves.toBeUndefined();
    expect(failOpenSpy).toHaveBeenCalledWith(
      'rate-limit-write-degraded',
      'createLimiter.getCount',
      expect.any(Error),
      expect.objectContaining({ userKey: '42' })
    );
  });

  // A malformed reply must route into the logged fail-open, never parse into a silent NaN.
  it.each([
    ['a short array', ['7']],
    ['a long array', ['7', 3600, 'x']],
    ['a null exec', null],
    ['a non-array object', { 0: '7', 1: 3600 }],
  ])('fails OPEN with a log on %s', async (_label, reply) => {
    redis.multi.mockReturnValueOnce(makeMulti(reply));
    const { limiter } = buildLimiter();
    await expect(limiter.getCount('42')).resolves.toBeUndefined();
    expect(failOpenSpy).toHaveBeenCalledTimes(1);
  });
});

describe('createLimiter — increment', () => {
  it('returns the INCRBY result', async () => {
    redis.exists.mockResolvedValueOnce(1);
    redis.incrBy.mockResolvedValueOnce(4);
    const { limiter, fetchCount } = buildLimiter();
    await expect(limiter.increment('42')).resolves.toBe(4);
    expect(redis.incrBy).toHaveBeenCalledWith('download:count:42', 1);
    expect(fetchCount).not.toHaveBeenCalled();
  });

  it('seeds a missing count before incrementing', async () => {
    redis.exists.mockResolvedValueOnce(0);
    redis.incrBy.mockResolvedValueOnce(6);
    const { limiter } = buildLimiter({ fetchCount: vi.fn().mockResolvedValue(5) });
    await expect(limiter.increment('42')).resolves.toBe(6);
    expect(redis.set).toHaveBeenCalledWith('download:count:42', 5, { EX: 3600 });
  });

  it('fails OPEN (returns the increment, logs, does not throw) when INCRBY rejects', async () => {
    redis.exists.mockResolvedValueOnce(1);
    redis.incrBy.mockRejectedValueOnce(new Error('cache down'));
    const { limiter } = buildLimiter();
    await expect(limiter.increment('42', 1)).resolves.toBe(1);
    expect(failOpenSpy).toHaveBeenCalledWith(
      'rate-limit-write-degraded',
      'createLimiter.increment',
      expect.any(Error),
      expect.objectContaining({ userKey: '42' })
    );
  });

  it('fails OPEN when the EXISTS read rejects', async () => {
    redis.exists.mockRejectedValueOnce(new Error('cache read timed out'));
    const { limiter } = buildLimiter();
    await expect(limiter.increment('42', 5)).resolves.toBe(5);
    expect(failOpenSpy).toHaveBeenCalledTimes(1);
  });

  it('a non-numeric INCRBY reply is a logged fail-open, not a count', async () => {
    redis.exists.mockResolvedValueOnce(1);
    redis.incrBy.mockResolvedValueOnce('OK' as never);
    const { limiter } = buildLimiter();
    await expect(limiter.increment('42', 1)).resolves.toBe(1);
    expect(failOpenSpy).toHaveBeenCalledTimes(1);
  });
});

describe('createLimiter — every counter command runs under the cluster guard', () => {
  it('gives each one a 1s deadline', async () => {
    redis.multi.mockReturnValueOnce(makeMulti(['7', -1]));
    redis.exists.mockResolvedValueOnce(0);
    redis.incrBy.mockResolvedValueOnce(1);

    const { limiter } = buildLimiter({ fetchCount: vi.fn().mockResolvedValue(5) });
    await limiter.getCount('42');
    await limiter.increment('42');

    expect(guardCall.mock.calls.map(([fn]) => fn)).toEqual([
      'createLimiter.counter.readWithTtl',
      'createLimiter.counter.write',
      'createLimiter.counter.exists',
      'createLimiter.counter.write',
      'createLimiter.counter.incrBy',
    ]);
    for (const [, , opts] of guardCall.mock.calls) expect(opts).toEqual({ deadlineMs: 1000 });
  });
});
