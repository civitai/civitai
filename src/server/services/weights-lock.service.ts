import { Prisma } from '@prisma/client';
import { CacheTTL } from '~/server/common/constants';
import { dbWrite } from '~/server/db/client';
import { getDbWithoutLag, preventReplicationLag } from '~/server/db/db-lag-helpers';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { fetchThroughCache } from '~/server/utils/cache-helpers';
import {
  isWeightsLocked,
  ModelVersionFlag,
} from '~/shared/constants/model-version-flags.constants';
import { parseKey } from '~/utils/s3-utils';
import { safeDecodeURIComponent } from '~/utils/delivery-worker';

const GENERATION_KEY = `${REDIS_KEYS.CACHES.WEIGHTS_LOCKED_KEYS}:generation` as const;
const newGeneration = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// The cache key carries a generation that every lock change replaces, so a fill computed before
// the change lands under a key no reader uses any more, and no reader is served the old set while
// another refreshes. Without a generation (evicted, or the cache unreadable) the set is read from
// the database. A database failure throws.
async function lockedKeysGeneration(): Promise<string | null> {
  try {
    const current = await redis.packed.get<string>(GENERATION_KEY);
    if (current) return current;
    const created = newGeneration();
    await redis.packed.set(GENERATION_KEY, created, { EX: CacheTTL.day });
    return created;
  } catch {
    return null;
  }
}

async function getLockedStorageKeys(): Promise<string[]> {
  const generation = await lockedKeysGeneration();
  if (!generation) return readLockedStorageKeys();
  return fetchThroughCache(
    `${REDIS_KEYS.CACHES.WEIGHTS_LOCKED_KEYS}:${generation}`,
    readLockedStorageKeys,
    { ttl: CacheTTL.sm }
  );
}

async function readLockedStorageKeys(): Promise<string[]> {
  // Right after a lock changes, read the primary: a lagging replica would cache the old set.
  const db = await getDbWithoutLag('weightsLockedKeys', 'all');
  const rows = await db.$queryRaw<{ url: string }[]>(Prisma.sql`
        SELECT mf.url
        FROM "ModelFile" mf
        JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
        WHERE (mv.flags & ${ModelVersionFlag.WeightsLocked}::int) <> 0
      `);
  return rows.map(({ url }) => parseKey(url).key);
}

/**
 * Whether any of `keys` (raw storage keys or file urls) names a file of a weights-locked version. Checks every form the
 * delivery worker would resolve the key to (`getDownloadUrl` parses it as a URL, then tries it
 * decoded and raw).
 */
export async function isWeightsLockedStorageKey(...keys: string[]): Promise<boolean> {
  const locked = await getLockedStorageKeys();
  if (!locked.length) return false;
  const candidates = new Set(
    keys.flatMap((key) => [key, parseKey(key).key]).flatMap((k) => [k, safeDecodeURIComponent(k)])
  );
  return locked.some(
    (lockedKey) => candidates.has(lockedKey) || candidates.has(safeDecodeURIComponent(lockedKey))
  );
}

export async function bustWeightsLockedStorageKeys() {
  await preventReplicationLag('weightsLockedKeys', 'all');
  await redis.packed.set(GENERATION_KEY, newGeneration(), { EX: CacheTTL.day });
}

/** After a file of `modelVersionId` is added or changed: a locked version's new key is locked at once. */
export async function bustWeightsLockedStorageKeysForVersion(modelVersionId: number) {
  // primary: runs right after the file write, and the replica may not have the version's lock yet.
  const version = await dbWrite.modelVersion.findUnique({
    where: { id: modelVersionId },
    select: { flags: true },
  });
  if (version && isWeightsLocked(version.flags)) await bustWeightsLockedStorageKeys();
}
