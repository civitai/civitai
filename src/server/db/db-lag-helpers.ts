import { createLagTracker } from '@civitai/db';
import { kyselyRead, kyselyWrite } from '~/server/db/kyselyDb';
import { env } from '~/env/server';
import { dbRead, dbWrite } from '~/server/db/client';
import { FLIPT_FEATURE_FLAGS, isFliptSync } from '~/server/flipt/client';
import { replicationLagCheckFailOpenCounter } from '~/server/prom/cluster-cache-guard.metrics';
import {
  ClusterCacheUnavailableError,
  clusterCacheGuard,
} from '~/server/redis/cluster-cache-guard';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';

// Shared recent-write tracker (@civitai/db). Redis is injected as the flag store — the package stays
// redis-agnostic. The Flipt global kill-switch + per-entity key scheme below stay app-side (domain).
// The flag read goes through the cluster-cache guard, bounded at REPLICATION_LAG_CHECK_TIMEOUT_MS
// (and short-circuited while the guard's breaker is open): a cache that cannot answer routes the
// read to the replica — what a missing flag means — instead of holding every page read it fronts.
// The guard owns the bound and the logging, so the tracker's own bound is off here.
const lagTracker = createLagTracker<RedisKeyTemplateCache>({
  store: {
    get: (key) =>
      clusterCacheGuard.call('db-lag-helpers.isStale', () => redis.get(key), {
        deadlineMs: env.REPLICATION_LAG_CHECK_TIMEOUT_MS,
      }),
    set: (key, value, opts) => redis.set(key, value, opts),
  },
  delaySeconds: env.REPLICATION_LAG_DELAY,
  readTimeoutMs: 0,
  onReadFailure: (_reason, err) => {
    const reason = err instanceof ClusterCacheUnavailableError ? err.reason : 'error';
    replicationLagCheckFailOpenCounter.inc({ reason });
  },
});

type LaggingType =
  | 'model'
  | 'modelVersion'
  // Both weights-lock sets (storage keys and training workflow ids) share one entry.
  | 'weightsLockedKeys'
  | 'resourceReview'
  | 'post'
  | 'postImages'
  | 'article'
  | 'imageResource'
  | 'userTrainingModels'
  | 'userArticles'
  | 'userApiKeys'
  | 'collection'
  | 'collectionItem'
  | 'userCollections'
  | 'userPostedOutputs'
  | 'userGenerationDisputes';

/** The `collectionItem` lag id of an item's entry in a collection. */
export const collectionItemLagId = (collectionId: number, itemKey: string, itemId: unknown) =>
  `${collectionId}:${itemKey}:${itemId}`;

function lagKey(type: LaggingType, id: number | string) {
  return `${REDIS_KEYS.LAG_HELPER}:${type}:${id}` as RedisKeyTemplateCache;
}

function isHighReplicationLagMode() {
  // Synchronous eval — null when Flipt hasn't initialized yet; treat that as off.
  return isFliptSync(FLIPT_FEATURE_FLAGS.HIGH_REPLICATION_LAG_MODE) === true;
}

// Called with (type, id): returns dbWrite only when a recent write flagged
// that specific entity in Redis. The Flipt flag does NOT override this path —
// per-id is already precise, and flipping every targeted reader to primary
// would flood it.
// Called with no args: falls back to the HIGH_REPLICATION_LAG_MODE Flipt flag
// as a global kill-switch for RAW reads that have no per-id flagging (e.g.
// reaction toggles).
export async function getDbWithoutLag(type?: LaggingType, id?: number | string) {
  if (env.REPLICATION_LAG_DELAY <= 0) return dbRead;
  if (type === undefined || id === undefined || id === null) {
    return isHighReplicationLagMode() ? dbWrite : dbRead;
  }
  return (await lagTracker.isStale(lagKey(type, id))) ? dbWrite : dbRead;
}

// Kysely twin of getDbWithoutLag — same lag decision, returns the @civitai/db-queries client vars so migrated
// (Kysely) read paths get identical read-your-writes routing. The write side (preventReplicationLag /
// markFresh) is shared and unchanged.
export async function getKyselyWithoutLag(type?: LaggingType, id?: number | string) {
  if (env.REPLICATION_LAG_DELAY <= 0) return kyselyRead;
  if (type === undefined || id === undefined || id === null) {
    return isHighReplicationLagMode() ? kyselyWrite : kyselyRead;
  }
  return (await lagTracker.isStale(lagKey(type, id))) ? kyselyWrite : kyselyRead;
}

// The Kysely client on the same pool as a Prisma client `getDbWithoutLag` returned (the primary for
// dbWrite, the replica for dbRead), for a read that already took the lag decision once and serves
// some of its statements through Kysely.
export function kyselyMatching(db: typeof dbRead | typeof dbWrite) {
  return db === dbWrite ? kyselyWrite : kyselyRead;
}

export async function preventReplicationLag(type: LaggingType, id?: number | string) {
  if (id === undefined || id === null) return;
  await lagTracker.markFresh(lagKey(type, id));
}

// Batch variant: routes the whole batch to dbWrite when ANY id has the lag flag.
// Correctness over marginal perf — batches are typically small and a full-primary
// read is preferable to splitting queries. Flipt kill-switch intentionally does
// not override the batch path — callers with ids are precise.
export async function getDbWithoutLagBatch(type: LaggingType, ids: (number | string)[]) {
  if (env.REPLICATION_LAG_DELAY <= 0 || ids.length === 0) return dbRead;
  const stale = await Promise.all(ids.map((id) => lagTracker.isStale(lagKey(type, id))));
  return stale.some(Boolean) ? dbWrite : dbRead;
}

export async function preventReplicationLagBatch(type: LaggingType, ids: (number | string)[]) {
  if (env.REPLICATION_LAG_DELAY <= 0 || ids.length === 0) return;
  await Promise.all(ids.map((id) => lagTracker.markFresh(lagKey(type, id))));
}

// Readers route via getDbWithoutLag('model', modelId) for model-page queries AND
// getDbWithoutLag('modelVersion', versionId) for direct version lookups. Any
// mutation touching a ModelVersion row must flag both so either access path
// catches the lag window.
export async function preventModelVersionLagBatch(
  modelIds: number | number[],
  versionIds: number | number[]
) {
  const mIds = Array.isArray(modelIds) ? modelIds : [modelIds];
  const vIds = Array.isArray(versionIds) ? versionIds : [versionIds];
  await Promise.all([
    preventReplicationLagBatch('model', mIds),
    preventReplicationLagBatch('modelVersion', vIds),
  ]);
}

export const preventModelVersionLag = (modelId: number, versionId: number) =>
  preventModelVersionLagBatch(modelId, versionId);
