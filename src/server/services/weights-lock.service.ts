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

// Cache key carries a generation replaced on every lock change, so a fill computed before the
// change lands under an unused key. If the cache is down, read the database; a database failure
// throws.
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

// Both locked sets live under the same generation, so one bust refreshes both.
async function throughLockedCache<T>(name: string, read: () => Promise<T>): Promise<T> {
  const generation = await lockedKeysGeneration();
  if (!generation) return read();
  return fetchThroughCache(`${REDIS_KEYS.CACHES.WEIGHTS_LOCKED_KEYS}:${name}${generation}`, read, {
    ttl: CacheTTL.sm,
  });
}

const getLockedStorageKeys = () => throughLockedCache('', readLockedStorageKeys);

/**
 * The version is weights-locked, in SQL. A literal, not a bind parameter, so the planner can match
 * the partial index "ModelVersion_weightsLocked_idx", whose predicate is this expression exactly.
 */
export const weightsLockedSql = (alias: 'lv' | 'mv') =>
  Prisma.raw(`(${alias}.flags & ${ModelVersionFlag.WeightsLocked}) <> 0`);

async function readLockedTrainingWorkflowIds(): Promise<string[]> {
  const db = await getDbWithoutLag('weightsLockedKeys', 'all');
  // Every link a training run has to a locked version, whoever owns the model now. A Model.meta link
  // names the model, so any locked version of it counts.
  const rows = await db.$queryRaw<{ workflowId: string }[]>(Prisma.sql`
        SELECT DISTINCT w."workflowId" FROM (
          SELECT m.meta->>'trainingStudioWorkflowId' AS "workflowId"
          FROM "ModelVersion" lv JOIN "Model" m ON m.id = lv."modelId"
          WHERE ${weightsLockedSql('lv')}
          UNION ALL
          SELECT lv.meta->>'trainingWorkflowId' FROM "ModelVersion" lv
          WHERE ${weightsLockedSql('lv')}
          UNION ALL
          SELECT lv.meta->>'trainingStudioWorkflowId' FROM "ModelVersion" lv
          WHERE ${weightsLockedSql('lv')}
          UNION ALL
          SELECT mf.metadata->'trainingResults'->>'workflowId'
          FROM "ModelVersion" lv
          JOIN "ModelFile" mf ON mf."modelVersionId" = lv.id AND mf.type = 'Training Data'
          WHERE ${weightsLockedSql('lv')}
        ) w
        WHERE w."workflowId" IS NOT NULL
      `);
  return rows.map(({ workflowId }) => workflowId);
}

/**
 * Which of `workflowIds` trained a weights-locked version, whoever owns its model now. Throws when
 * the set can't be read; callers withhold on a throw.
 */
export async function lockedTrainingWorkflowIds(workflowIds: string[]): Promise<string[]> {
  if (workflowIds.length === 0) return [];
  const locked = new Set(await throughLockedCache('workflows:', readLockedTrainingWorkflowIds));
  return workflowIds.filter((id) => locked.has(id));
}

async function readLockedVersionIds(): Promise<number[]> {
  const db = await getDbWithoutLag('weightsLockedKeys', 'all');
  const rows = await db.$queryRaw<{ id: number }[]>(
    Prisma.sql`SELECT lv.id FROM "ModelVersion" lv WHERE ${weightsLockedSql('lv')}`
  );
  return rows.map(({ id }) => id);
}

/** Every weights-locked version's id, for a filter the database can't express on `flags`. */
export const getLockedVersionIds = () => throughLockedCache('versions:', readLockedVersionIds);

async function readLockedStorageKeys(): Promise<string[]> {
  // Right after a lock changes, read the primary: a lagging replica would cache the old set.
  const db = await getDbWithoutLag('weightsLockedKeys', 'all');
  const rows = await db.$queryRaw<{ url: string }[]>(Prisma.sql`
        SELECT mf.url
        FROM "ModelFile" mf
        JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
        WHERE ${weightsLockedSql('mv')}
      `);
  return rows.map(({ url }) => parseKey(url).key);
}

/**
 * Whether any of `keys` (storage keys or file urls) names a file of a weights-locked version, in
 * any form the delivery worker resolves it to.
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
