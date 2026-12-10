import { defaultOauthBuzzLimit, hasBuzzLimit } from '~/server/auth/oauth-buzz-limit';
import type { BuzzBudget, BuzzLimit } from '~/server/schema/api-key.schema';

/** Which write the block consent mirror is making. */
export type ConsentMirrorOrigin =
  /** A block token mint (block-tokens): never raises the consent's limit. */
  | 'mint'
  /** The user's own grant (blocks.router consent): written as given, capped at the plan default. */
  | 'grant';

/** Budgets with the same key meter the same window, so only the lowest of them binds. */
function windowKey(budget: BuzzBudget): string {
  const currencies = [...(budget.currencies ?? [])].sort().join(',');
  if (budget.type === 'sliding') return `sliding:${budget.window}:${budget.unit}:${currencies}`;
  if (budget.type === 'rollover') return `rollover:${budget.cron}:${currencies}`;
  return `${budget.type}:${currencies}`;
}

/**
 * Every window either limit has, at the lower of the two limits where both have it. Never looser
 * than `a` or `b`.
 */
export function minPerWindow(a: BuzzLimit, b: BuzzLimit): BuzzLimit {
  const merged = new Map<string, BuzzBudget>();
  for (const budget of [...a, ...b]) {
    const key = windowKey(budget);
    const held = merged.get(key);
    if (!held || budget.limit < held.limit) merged.set(key, budget);
  }
  return [...merged.values()];
}

/**
 * The limit the mirror writes. The block's budget is capped at the plan default either way. A
 * grant writes it as is (no budget writes none, and the default then applies). A mint keeps the
 * existing limit and only lowers it per window, so a cap the user set elsewhere (Connected apps,
 * the consent screen) is never raised or removed by a mint.
 */
export function mirroredBuzzLimit(opts: {
  origin: ConsentMirrorOrigin;
  existing: BuzzLimit | null;
  requested: BuzzLimit | null;
  planBuzzPerDay: number;
}): BuzzLimit | null {
  const { origin, existing, requested, planBuzzPerDay } = opts;
  const capped = hasBuzzLimit(requested)
    ? minPerWindow(requested, defaultOauthBuzzLimit(planBuzzPerDay))
    : null;
  if (origin === 'grant') return capped;
  if (!hasBuzzLimit(existing)) return capped;
  if (!capped) return existing;
  return minPerWindow(existing, capped);
}
