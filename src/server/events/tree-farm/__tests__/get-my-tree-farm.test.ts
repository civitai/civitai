import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  getMyReadyCount,
  getMyTreeFarm,
  refreshMyReadyCount,
} from '~/server/events/tree-farm/tree-farm.service';

beforeEach(() => {
  dbMock.dbWrite.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockReset();
});

describe('getMyTreeFarm', () => {
  it('returns name and the drawable fields of each ornament, null for a missing or non-string one', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValueOnce([
      {
        cosmeticId: 1,
        name: 'Plain bauble',
        data: { url: 'a.png', shape: 'bauble', color: 'red', tier: 'rare' },
        starter: true,
        hungToday: false,
      },
      {
        cosmeticId: 2,
        name: 'Odd',
        data: { url: 7, shape: 'egg' },
        starter: false,
        hungToday: true,
      },
      { cosmeticId: 3, name: 'Bare', data: null, starter: false, hungToday: false },
    ] as never);

    const res = await getMyTreeFarm(5);

    expect(res.starterCosmeticId).toBe(1);
    expect(res.readyToday).toBe(2);
    expect(res.ornaments).toEqual([
      {
        cosmeticId: 1,
        name: 'Plain bauble',
        url: 'a.png',
        shape: 'bauble',
        color: 'red',
        tier: 'rare',
        hungToday: false,
      },
      {
        cosmeticId: 2,
        name: 'Odd',
        url: null,
        shape: 'egg',
        color: null,
        tier: null,
        hungToday: true,
      },
      {
        cosmeticId: 3,
        name: 'Bare',
        url: null,
        shape: null,
        color: null,
        tier: null,
        hungToday: false,
      },
    ]);
  });
});

/**
 * The event strip's count: a replica read cached per user (the strip is on every page). Redis is
 * the boundary, held here as a map so a write is what the next read sees.
 */
describe('getMyReadyCount', () => {
  const row = (cosmeticId: number, hungToday: boolean) =>
    ({ cosmeticId, name: 'x', data: null, starter: false, hungToday } as never);
  let store: Map<string, unknown>;
  beforeEach(() => {
    store = new Map();
    redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
    redisMock.redis.packed.set.mockImplementation(async (key: string, value: unknown) => {
      store.set(key, value);
      return 'OK';
    });
    redisMock.redis.setNxKeepTtlWithEx.mockResolvedValue(true as never);
  });
  afterEach(() => vi.useRealTimers());

  it('counts the owned ornaments not hung today, from the replica', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([row(1, false), row(2, true), row(3, false)]);
    expect(await getMyReadyCount(5)).toBe(2);
    expect(dbMock.dbWrite.$queryRaw).not.toHaveBeenCalled();
  });

  // Most viewers of the strip have never played: their 0 must be cached like any other count.
  it('serves a cached 0 without reading the database again', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([]);
    expect(await getMyReadyCount(5)).toBe(0);
    expect(await getMyReadyCount(5)).toBe(0);
    expect(dbMock.dbRead.$queryRaw).toHaveBeenCalledTimes(1);
  });

  // The replica can still show the ornament as unhung right after the hang commits.
  it('after a hang, serves the primary count and not a lagging replica', async () => {
    dbMock.dbWrite.$queryRaw.mockResolvedValue([row(1, true), row(2, false)]);
    dbMock.dbRead.$queryRaw.mockResolvedValue([row(1, false), row(2, false)]);
    await refreshMyReadyCount(5);
    expect(await getMyReadyCount(5)).toBe(1);
  });

  it('after a hang whose primary read fails, does not serve the pre-hang count', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([row(1, false), row(2, false)]);
    expect(await getMyReadyCount(5)).toBe(2);
    dbMock.dbWrite.$queryRaw.mockRejectedValueOnce(new Error('primary down'));
    await refreshMyReadyCount(5);
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([row(1, true), row(2, false)]);
    expect(await getMyReadyCount(5)).toBe(1);
  });

  it('starts a fresh count at the UTC reset, even inside the TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T23:59:00Z'));
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([row(1, true)]);
    expect(await getMyReadyCount(5)).toBe(0);

    vi.setSystemTime(new Date('2026-12-11T00:01:00Z'));
    dbMock.dbRead.$queryRaw.mockResolvedValueOnce([row(1, false)]);
    expect(await getMyReadyCount(5)).toBe(1);
  });
});
