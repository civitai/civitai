import { describe, expect, it, vi } from 'vitest';

// The moderators' live config on the original game's key, tighter per minute than the built-in limits.
vi.mock('$lib/server/redis', () => ({
  getSysRedis: () => ({
    packed: { get: async () => ({ perMinute: 2, perHour: 600, perDay: 4500 }) },
  }),
  getCacheRedis: () => ({}),
}));

const { queueDeps } = await import('./runtime');

describe('queueDeps.voteLimits', () => {
  it('paces a pod that has not read the live limits yet on the live ones, not the built-in ones', async () => {
    expect(await queueDeps.voteLimits).toEqual([
      { windowSeconds: 60, max: 2 },
      { windowSeconds: 3600, max: 600 },
      { windowSeconds: 86400, max: 4500 },
    ]);
  });
});
