import { Prisma } from '@prisma/client';
import { CacheTTL } from '~/server/common/constants';
import { dbRead } from '~/server/db/client';
import { REDIS_KEYS } from '~/server/redis/client';
import { bustFetchThroughCache, fetchThroughCache } from '~/server/utils/cache-helpers';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { parseKey } from '~/utils/s3-utils';
import { safeDecodeURIComponent } from '~/utils/delivery-worker';

// Only a handful of versions are ever locked, so the whole set is one cached list. A cache read
// that fails falls through to the database (`fetchThroughCache`); a database failure throws.
async function getLockedStorageKeys(): Promise<string[]> {
  return fetchThroughCache(
    REDIS_KEYS.CACHES.WEIGHTS_LOCKED_KEYS,
    async () => {
      const rows = await dbRead.$queryRaw<{ url: string }[]>(Prisma.sql`
        SELECT mf.url
        FROM "ModelFile" mf
        JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
        WHERE (mv.flags & ${ModelVersionFlag.WeightsLocked}::int) <> 0
      `);
      return rows.map(({ url }) => parseKey(url).key);
    },
    { ttl: CacheTTL.sm }
  );
}

/** Whether a raw storage key names a file of a weights-locked version, in either key encoding. */
export async function isWeightsLockedStorageKey(key: string): Promise<boolean> {
  const locked = await getLockedStorageKeys();
  if (!locked.length) return false;
  const candidates = new Set([key, safeDecodeURIComponent(key)]);
  return locked.some(
    (lockedKey) => candidates.has(lockedKey) || candidates.has(safeDecodeURIComponent(lockedKey))
  );
}

export const bustWeightsLockedStorageKeys = () =>
  bustFetchThroughCache(REDIS_KEYS.CACHES.WEIGHTS_LOCKED_KEYS);
