import { REDIS_KEYS, type RedisKeyTemplateCache } from '@civitai/redis';
import { getRedis } from './redis';

/**
 * When the moderator's orchestrator sign-in runs out (the stored hub token's lifetime), or null when
 * there is none or it cannot be read. For telling them before it does; nothing renews it.
 */
export async function orchestratorSignInExpiresAt(userId: number): Promise<Date | null> {
  try {
    const seconds = await getRedis().ttl(
      `${REDIS_KEYS.APP.ORCHESTRATOR_TOKEN}:${userId}` as RedisKeyTemplateCache
    );
    return seconds > 0 ? new Date(Date.now() + seconds * 1000) : null;
  } catch {
    return null;
  }
}
