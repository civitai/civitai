import {
  CIVBOT_SETTINGS_KEY,
  parseCivBotSettings,
  type CivBotSettings,
} from '@civitai/shared/civbot';
import { dbKV } from '~/server/db/db-helpers';
import { REDIS_KEYS } from '~/server/redis/client';
import { fetchThroughCache } from '~/server/utils/cache-helpers';

/** CivBot's switches as the chat sees them: up to a minute old, so moderators' saves need no cache bust. */
export function getCivBotSettings(): Promise<CivBotSettings> {
  return fetchThroughCache(
    REDIS_KEYS.SYSTEM.CIVBOT_SETTINGS,
    async () => parseCivBotSettings(await dbKV.get(CIVBOT_SETTINGS_KEY)),
    { ttl: 60 }
  );
}

/** Uncached, for every token mint and job call, so pulling the brake stops new chats at once. */
export async function readCivBotSettings(): Promise<CivBotSettings> {
  return parseCivBotSettings(await dbKV.get(CIVBOT_SETTINGS_KEY));
}
