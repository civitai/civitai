/**
 * `BOT_CACHE_ORIGIN_TTL_S`: how long the bot HTML origin cache (`~/server/bot-cache/bot-cache-origin`)
 * keeps a stored render, in seconds. Import-free, so the env schema can use it.
 *
 * Never fails: a typo in the value must not take the app boot down with it. Unset, empty or not a
 * whole number gives the default; a whole number outside the range is clamped into it.
 */
export const BOT_CACHE_ORIGIN_TTL_DEFAULT_S = 300;
export const BOT_CACHE_ORIGIN_TTL_MIN_S = 60;
export const BOT_CACHE_ORIGIN_TTL_MAX_S = 21_600;

export function parseBotCacheOriginTtl(raw: unknown): number {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^-?\d+$/.test(text)) return BOT_CACHE_ORIGIN_TTL_DEFAULT_S;
  const seconds = Number(text);
  return Math.min(BOT_CACHE_ORIGIN_TTL_MAX_S, Math.max(BOT_CACHE_ORIGIN_TTL_MIN_S, seconds));
}
