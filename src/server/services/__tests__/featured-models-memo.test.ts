import { beforeEach, describe, expect, it, vi } from 'vitest';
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

    await bustFeaturedModelsCache();
    plant(33);
    expect(await getFeaturedModels()).toEqual(featured(33));
  });

  it('a failed read answers [] and is not kept: the next call reads again', async () => {
    // No shared entry, and the origin read fails: the caller gets the existing fail-open [].
    dbMock.dbRead.featuredModelVersion.findMany.mockRejectedValueOnce(new Error('db down'));
    expect(await getFeaturedModels()).toEqual([]);

    plant(44);
    expect(await getFeaturedModels()).toEqual(featured(44));
  });
});
