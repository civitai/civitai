import { getUsageLimitDef, type UsageLimitRef } from '~/shared/constants/usage-limits';

/**
 * The rules a `usageLimits(...)` ref serves with no KeyValue override, in the shape the fixed rule
 * lists had (`{ limit, period, errorMessage? }`), for tests that read what a router hands
 * `rateLimit()`.
 */
export function codeRulesOf(ref: UsageLimitRef) {
  return ref.usageLimitIds.map((id) => {
    const def = getUsageLimitDef(id);
    if (def.window.type !== 'rolling') throw new Error(`${id} is not a rolling-window limit`);
    const message = typeof def.message === 'string' ? def.message : undefined;
    return {
      limit: def.base,
      period: def.window.seconds,
      ...(message ? { errorMessage: message } : {}),
    };
  });
}
