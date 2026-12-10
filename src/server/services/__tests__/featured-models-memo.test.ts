import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';
import { bustFeaturedModelsCache, getFeaturedModels } from '~/server/services/model.service';

/**
 * The featured list is read on hot per-call paths: the mini endpoint reads it twice per call, once
 * through `getShouldChargeForResources` and once for `isFeatured`. Each pod keeps the decoded list
 * for a minute instead of pulling the shared Redis entry on every read. Redis is a map here, so the
 * entry another writer plants is what a read gets back.
 */

const KEY = REDIS_KEYS.CACHES.FEATURED_MODELS;
const STAMP = REDIS_KEYS.CACHES.FEATURED_MODELS_STAMP;
const LOCK = `${REDIS_KEYS.CACHE_LOCKS}:${KEY}`;
const MEMO_MS = 60_000;

const featured = (modelId: number) => [
  { modelId, modelVersionId: modelId * 10, position: 1, baseModel: 'SDXL 1.0', type: 'LORA' },
];

let store: ReturnType<typeof installFakeCacheRedis>;
let now = Date.UTC(2026, 11, 8, 12);
const reads = () =>
  (redisMock.redis.packed.get as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter(
    ([key]) => key === KEY
  ).length;
const plant = (modelId: number) =>
  store.plant(KEY, { data: featured(modelId), cachedAt: Date.now() }, 360);
/** The featured rows the database answers with, shaped as `featured(modelId)` once loaded. */
const dbHas = (modelId: number) =>
  dbMock.dbRead.featuredModelVersion.findMany.mockResolvedValue([
    {
      position: 1,
      modelVersion: {
        id: modelId * 10,
        modelId,
        baseModel: 'SDXL 1.0',
        model: { type: 'LORA' },
      },
    },
  ]);
/** What another pod's `bustFeaturedModelsCache` leaves in Redis: a refilled entry, a new stamp. */
const peerBust = async (modelId: number) => {
  plant(modelId);
  await redisMock.redis.incrBy(STAMP, 1);
};

beforeEach(async () => {
  // Each test starts a fresh memo window, well past the previous test's.
  now += 10 * MEMO_MS;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  store = installFakeCacheRedis();
  // Drops this pod's copy left by the previous test.
  await bustFeaturedModelsCache();
  redisMock.redis.packed.get.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('getFeaturedModels per-pod memo', () => {
  it('a burst of mini-shaped calls (two reads each) reads the shared entry once', async () => {
    plant(11);
    const results = [];
    for (let call = 0; call < 50; call++)
      results.push(...(await Promise.all([getFeaturedModels(), getFeaturedModels()])));

    expect(reads()).toBe(1);
    for (const list of results) expect(list).toEqual(featured(11));
  });

  it('serves its copy for at most a minute, then reads the shared entry again', async () => {
    plant(11);
    expect(await getFeaturedModels()).toEqual(featured(11));
    // Another pod refreshed the shared entry.
    plant(22);

    vi.setSystemTime(now + MEMO_MS - 1_000);
    expect(await getFeaturedModels()).toEqual(featured(11));
    vi.setSystemTime(now + MEMO_MS + 1_000);
    expect(await getFeaturedModels()).toEqual(featured(22));
    expect(reads()).toBe(2);
  });

  it('a bust drops this pod copy, so the next read sees the new list', async () => {
    plant(11);
    expect(await getFeaturedModels()).toEqual(featured(11));

    dbHas(33);
    await bustFeaturedModelsCache();
    expect(await getFeaturedModels()).toEqual(featured(33));
  });

  // The busting jobs rebuild the featured home block (an hour in Redis) and have the orchestrator
  // re-fetch mini straight after the bust, and any pod may serve those. So a bust on another pod
  // must reach this pod's copy at once, not when its minute is up.
  it("a bust on another pod drops this pod's copy on the next read", async () => {
    plant(11);
    expect(await getFeaturedModels()).toEqual(featured(11));

    await peerBust(55);
    vi.setSystemTime(now + 1_000);
    expect(await getFeaturedModels()).toEqual(featured(55));
    // And the new copy is kept: the stamp did not move again.
    expect(await getFeaturedModels()).toEqual(featured(55));
    expect(reads()).toBe(2);
  });

  it("the bust refills the shared entry, so a peer's refresh lock cannot hand back the old list", async () => {
    plant(11);
    expect(await getFeaturedModels()).toEqual(featured(11));
    // Another pod holds the refresh lock: a reader of an entry marked stale would get the old data.
    store.plant(LOCK, '1', 10);

    // What the entry holds when the stamp moves: a pod that sees the new stamp reads it at once.
    let atStampMove: unknown;
    const incrBy = redisMock.redis.incrBy.getMockImplementation()!;
    redisMock.redis.incrBy.mockImplementation(async (key: string, by: number) => {
      if (key === STAMP) atStampMove = store.peek(KEY);
      return incrBy(key, by);
    });

    dbHas(66);
    await bustFeaturedModelsCache();
    expect(atStampMove).toEqual({ data: featured(66), cachedAt: now });
    expect(await getFeaturedModels()).toEqual(featured(66));
  });

  it('when the refill fails, the entry is only marked stale and the stamp moves again past the refresh lock', async () => {
    plant(11);
    dbMock.dbRead.featuredModelVersion.findMany.mockRejectedValueOnce(new Error('db down'));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
    vi.setSystemTime(now);

    let done = false;
    const bust = bustFeaturedModelsCache().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store.peek(KEY)).toEqual({ data: featured(11), cachedAt: 0 });
    // beforeEach's bust left the stamp at 1.
    expect(store.peek(STAMP)).toBe('2');
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    await bust;
    expect(store.peek(STAMP)).toBe('3');
  });

  it('a failed read answers [] and is not kept: the next call reads again', async () => {
    // No shared entry, and the origin read fails: the caller gets the existing fail-open [].
    store.delete(KEY);
    dbMock.dbRead.featuredModelVersion.findMany.mockRejectedValueOnce(new Error('db down'));
    expect(await getFeaturedModels()).toEqual([]);

    plant(44);
    expect(await getFeaturedModels()).toEqual(featured(44));
  });
});
