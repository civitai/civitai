import { envNumber } from '~/server/utils/shadow-sampler';

/**
 * `BOT_CACHE_ORIGIN_TTL_S`: how long the bot HTML origin cache (`~/server/bot-cache/bot-cache-origin`)
 * keeps a stored render, in seconds. `envNumber` is import-free, so the env schema may use it.
 *
 * Never fails: a typo in the value must not take the app boot down with it. Unset, blank or not a
 * finite number gives the default; anything else is truncated to whole seconds and clamped into
 * the range.
 */
export const BOT_CACHE_ORIGIN_TTL_DEFAULT_S = 300;
export const BOT_CACHE_ORIGIN_TTL_MIN_S = 60;
export const BOT_CACHE_ORIGIN_TTL_MAX_S = 3_600;

export function parseBotCacheOriginTtl(raw: unknown): number {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw : undefined;
  return Math.trunc(
    envNumber(
      text,
      BOT_CACHE_ORIGIN_TTL_DEFAULT_S,
      BOT_CACHE_ORIGIN_TTL_MIN_S,
      BOT_CACHE_ORIGIN_TTL_MAX_S
    )
  );
}
