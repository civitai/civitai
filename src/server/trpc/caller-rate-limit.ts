import { isDev, isPreview, isTest } from '~/env/other';
import { FLIPT_FEATURE_FLAGS, getFliptVariantDetailSync } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import { countTrpcCallerLimited } from '~/server/prom/trpc-caller-limit.metrics';
import { prefixCacheKey, redis } from '~/server/redis/client';
import { boundedClusterCall } from '~/server/utils/cluster-window-count';
import { rateLimitMetaFor, throwRateLimited } from '~/server/utils/rate-limit-error';
import type { SessionUser } from '~/types/session';

/**
 * A request-rate ceiling on every signed-in tRPC caller: per API key, per OAuth client, per
 * session, and per account across all of them. It sits in `publicProcedure`'s chain, so every
 * procedure is counted, and since tRPC runs the chain once per call, each procedure in a batch
 * counts on its own: batching cannot dodge it.
 *
 * Signed-out callers are not counted here: they have no account to key on, and the per-IP limits
 * cover them.
 *
 * Mode, from the `trpc-caller-rate-limit` Flipt variant (see FLIPT_FEATURE_FLAGS):
 * - `off`: nothing is counted.
 * - log-only, the default: calls are counted off the request path (the call never waits on the
 *   store), and a call over a limit is counted in `civitai_trpc_caller_limited_calls_total` and
 *   never refused.
 * - `enforce`: the call waits on the count, and one over a limit is refused with
 *   TOO_MANY_REQUESTS carrying the retry meta (`Retry-After`).
 * Either way, the first call over a limit in a window writes one `trpc-caller-rate-limit` log line
 * with the user id and the key id (never the key), so the account behind a script can be found.
 *
 * Counters are fixed windows on the cache cluster, keyed by window index, written by one script
 * per call. Every key of one caller carries the account's hash tag, so the script runs in one slot.
 * A store failure or timeout admits the call: this is abuse control on reads, not authorization.
 *
 * Exempt: moderators (as `rateLimit()` exempts them), server-side calls (`cache: null`, the
 * contexts page prefetches build; the HTTP route's `createContext` always sets a cache object), and
 * dev, test and preview (as `rateLimit()`; preview shares a few CI smoke accounts).
 */

export type CallerRateLimitMode = 'off' | 'log' | 'enforce';
export type CallerKind = 'api_key' | 'oauth' | 'session';
export type CallerLimitGroup = 'general' | 'image_detail';
export type CallerLimitScope = 'caller' | 'account';
export type CallerLimitWindow = { max: number; windowSeconds: number };

/** The image detail reads a script walking ids calls: their own, much lower ceiling. */
export const IMAGE_DETAIL_PROCEDURES: ReadonlySet<string> = new Set([
  'image.get',
  'image.getDetail',
  'image.getGenerationData',
  'image.getStats',
  'image.getPublicProcessData',
]);

/**
 * Sized from 7 days of production traffic (see the PR that added this): well above the heaviest
 * signed-in users, well below a script. The account limit is twice the caller limit, so a second
 * key or a key beside a session cannot double an account's budget.
 */
export const CALLER_RATE_LIMITS: Record<
  CallerLimitGroup,
  Record<CallerLimitScope, readonly CallerLimitWindow[]>
> = {
  general: {
    caller: [
      { max: 6000, windowSeconds: 60 },
      { max: 1500, windowSeconds: 10 },
    ],
    account: [{ max: 12000, windowSeconds: 60 }],
  },
  image_detail: {
    caller: [
      { max: 600, windowSeconds: 60 },
      { max: 150, windowSeconds: 10 },
    ],
    account: [{ max: 1200, windowSeconds: 60 }],
  },
};

export const CALLER_RATE_LIMIT_MESSAGE =
  'Too many requests from this account or API key. Please slow down and retry shortly.';

/** How long the enforcing count may wait on the store before the call is admitted uncounted. */
const ENFORCE_DEADLINE_MS = 250;
/** A window's counter outlives its window by this much, so a late call never re-creates it. */
const COUNTER_TTL_SLACK_SECONDS = 10;
/**
 * The counters' namespace. A literal, not a REDIS_KEYS entry, so it carries the environment
 * namespace only through `prefixCacheKey` (as `public-api-rate-limit.ts` does): without it a
 * non-production deployment would count against production callers' windows.
 */
const COUNTER_KEY_PREFIX = 'trpc:caller-limit';

type CallerContext = {
  user?: SessionUser;
  bannedUser?: SessionUser;
  apiKeyId?: number;
  apiKeyType?: string;
  subject?: { type: 'apiKey'; id: number } | { type: 'oauth'; id: string };
  cache?: unknown;
};

export type CallerSubject = {
  kind: CallerKind;
  userId: number;
  /** This caller's own bucket: the key, the OAuth client for this user, or the session. */
  bucket: string;
  apiKeyId?: number;
  apiKeyType?: string;
  oauthClientId?: string;
};

/** Who a call is counted against, or `null` when it is not counted. */
export function callerLimitSubject(ctx: CallerContext): CallerSubject | null {
  if (ctx.cache === null) return null;
  const user = ctx.user ?? ctx.bannedUser;
  if (!user || user.id == null) return null;
  if (ctx.user?.isModerator) return null;
  const userId = user.id;
  // An OAuth access token rotates (and with it the key id), so an OAuth caller is keyed on its
  // client for this user, which does not.
  if (ctx.subject?.type === 'oauth') {
    const oauthClientId = String(ctx.subject.id);
    return {
      kind: 'oauth',
      userId,
      bucket: `oauth:${oauthClientId}`,
      apiKeyId: ctx.apiKeyId,
      apiKeyType: ctx.apiKeyType,
      oauthClientId,
    };
  }
  if (ctx.apiKeyId != null)
    return {
      kind: 'api_key',
      userId,
      bucket: `key:${ctx.apiKeyId}`,
      apiKeyId: ctx.apiKeyId,
      apiKeyType: ctx.apiKeyType,
    };
  return { kind: 'session', userId, bucket: 'session' };
}

export type CallerLimitCounter = {
  key: string;
  group: CallerLimitGroup;
  scope: CallerLimitScope;
  max: number;
  windowSeconds: number;
  /** When this window ends, epoch seconds. */
  windowEndsAt: number;
};

/** The counters one call to `path` adds to, all in the account's hash slot. */
export function callerLimitCounters(
  subject: CallerSubject,
  path: string,
  nowMs: number
): CallerLimitCounter[] {
  const groups: CallerLimitGroup[] = IMAGE_DETAIL_PROCEDURES.has(path)
    ? ['general', 'image_detail']
    : ['general'];
  const nowSec = Math.floor(nowMs / 1000);
  const counters: CallerLimitCounter[] = [];
  for (const group of groups) {
    for (const scope of ['caller', 'account'] as const) {
      const bucket = scope === 'caller' ? subject.bucket : 'account';
      for (const { max, windowSeconds } of CALLER_RATE_LIMITS[group][scope]) {
        const index = Math.floor(nowSec / windowSeconds);
        counters.push({
          key: prefixCacheKey(
            `${COUNTER_KEY_PREFIX}:{u:${subject.userId}}:${bucket}:${group}:${windowSeconds}:${index}`
          ),
          group,
          scope,
          max,
          windowSeconds,
          windowEndsAt: (index + 1) * windowSeconds,
        });
      }
    }
  }
  return counters;
}

/**
 * Adds one to each key and answers the totals. A counter's TTL is set by the call that creates it,
 * in the same script, so no counter is ever left without one.
 */
export const CALLER_LIMIT_SCRIPT = `
local out = {}
for i, key in ipairs(KEYS) do
  local c = redis.call('INCR', key)
  if c == 1 then redis.call('EXPIRE', key, tonumber(ARGV[i])) end
  out[i] = c
end
return out
`;

/** The `trpc-caller-rate-limit` mode. Anything but `off` or `enforce` is log-only. */
export function callerRateLimitMode(): CallerRateLimitMode {
  try {
    const detail = getFliptVariantDetailSync(FLIPT_FEATURE_FLAGS.TRPC_CALLER_RATE_LIMIT);
    const variant = detail?.match ? detail.variantKey : undefined;
    return variant === 'off' || variant === 'enforce' ? variant : 'log';
  } catch {
    return 'log';
  }
}

export type CallerLimitVerdict = { limited: false } | { limited: true; retryAfterSeconds: number };

/**
 * Counts one call against every counter, reports the ones it took over their limit, and answers
 * whether any did. Never throws: a store failure answers not limited.
 */
/** RED-FIRST STUB: counts nothing. Replaced by the implementation in the next commit. */
export async function countCallerCall(args: {
  subject: CallerSubject;
  path: string;
  mode: Exclude<CallerRateLimitMode, 'off'>;
  nowMs?: number;
  deadlineMs?: number;
}): Promise<CallerLimitVerdict> {
  void args;
  void [countTrpcCallerLimited, boundedClusterCall, redis];
  void [rateLimitMetaFor, throwRateLimited, ENFORCE_DEADLINE_MS, COUNTER_TTL_SLACK_SECONDS];
  return { limited: false };
}

/** RED-FIRST STUB: never counts, never refuses. */
export async function runCallerRateLimit<T>(args: {
  ctx: CallerContext;
  path: string;
  next: () => Promise<T>;
}): Promise<T> {
  void [isDev, isTest, isPreview];
  return args.next();
}
