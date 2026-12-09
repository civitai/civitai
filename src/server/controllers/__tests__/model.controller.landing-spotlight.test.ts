import { beforeEach, describe, expect, it } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import '~/__tests__/mocks/logging.mock';
import { getModelsLandingHandler } from '~/server/controllers/model.controller';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * With `modelsLanding` off the spotlight table is never queried: that keeps the landing safe on a
 * database where its migration is not applied yet.
 */

const PG = 1;
const ctx = (modelsLanding: boolean) =>
  ({ features: { modelsLanding }, req: { headers: { host: 'unknown.test' } } } as never);

beforeEach(() => {
  installFakeCacheRedis();
});

/** Hot is answered from its cache entry, so only the spotlight read reaches the database. */
async function seedHot() {
  const { redis } = await import('~/server/redis/client');
  await redis.packed.set(`${REDIS_KEYS.CACHES.MODELS_LANDING_HOT}:none:${PG}`, {
    data: [],
    cachedAt: Date.now(),
  });
}

describe('getLanding and the modelsLanding flag', () => {
  it('never reads the spotlight with the flag off, and reads it with the flag on', async () => {
    await seedHot();

    // Off first, on a cold cache: an entry left by the flag-on call would hide a query.
    expect(
      await getModelsLandingHandler({ input: { browsingLevel: PG }, ctx: ctx(false) })
    ).toEqual({ spotlight: [], hot: [] });
    expect(dbMock.dbRead.landingSpotlight.findMany).not.toHaveBeenCalled();

    expect(await getModelsLandingHandler({ input: { browsingLevel: PG }, ctx: ctx(true) })).toEqual(
      {
        spotlight: [],
        hot: [],
      }
    );
    expect(dbMock.dbRead.landingSpotlight.findMany).toHaveBeenCalledTimes(1);
  });
});
