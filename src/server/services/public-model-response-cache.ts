import { env } from '~/env/server';
import { redis, REDIS_KEYS, type RedisKeyTemplateCache } from '~/server/redis/client';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';

// Public-response cache (origin-side cache for GET /api/v1/models/[id]) toggle — only ever
// populated on Datapacket. Its one writer was that route's Node handler, deleted: the Go feed service
// reads the key (FEED_GO_MODEL_RESPONSE_CACHE) and builds every miss itself, never writing it. The
// bust stays while the Go service reads the key, so an entry written before the deletion is still
// dropped on a model change.
const publicModelResponseCacheEnabled = () => env.IS_DATAPACKET;

export function publicModelResponseKey(
  modelId: number,
  browsingLevel: number
): RedisKeyTemplateCache {
  // `v2`: bodies whose card images are held to the level. Bump when the body's filtering changes,
  // so entries built by the previous code are not read.
  return `${REDIS_KEYS.CACHES.PUBLIC_MODEL_RESPONSE}:v2:${modelId}:${browsingLevel}`;
}

// Drops the origin-side cached GET /api/v1/models/[id] response, whose read keys off the key's
// presence. Never throws into the mutation path: a failed delete leaves the entry to its TTL.
export async function bustPublicModelResponseCache(modelId: number | number[]) {
  if (!publicModelResponseCacheEnabled()) return;
  const modelIds = Array.isArray(modelId) ? modelId : [modelId];
  if (modelIds.length === 0) return;
  const keys = modelIds.flatMap((id) => [
    publicModelResponseKey(id, allBrowsingLevelsFlag),
    publicModelResponseKey(id, sfwBrowsingLevelsFlag),
  ]);
  await redis.del(keys).catch(() => undefined);
}
