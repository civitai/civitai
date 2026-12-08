import { isDev, isPreview, isTest } from '~/env/other';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS, getFliptVariantDetailSync } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  countTrpcCallerLimited,
  countTrpcCallerLimitStoreFailure,
} from '~/server/prom/trpc-caller-limit.metrics';
import { prefixCacheKey, redis } from '~/server/redis/client';
import { rateLimitMetaFor, throwRateLimited } from '~/server/utils/rate-limit-error';
import type { SessionUser } from '~/types/session';

/**
 * A request-rate ceiling on every signed-in tRPC caller: per API key, per OAuth client, per
 * session, and per account across all of them. It sits in `publicProcedure`'s chain, so every
 * procedure is counted, and since tRPC runs the chain once per call, each procedure in a batch
 * counts on its own: batching cannot dodge it.
 *
 * Signed-out callers are not counted here: they have no account to key on.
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
 * A call that takes one of its caller's own counters over its limit does not add to the account's
 * counters, so a runaway key's refused calls cannot lock the rest of the account out.
 *
 * A store failure or timeout admits the call: this is abuse control on reads, not authorization.
 * The script is called with a bare deadline, not through the cluster-cache guard, as
 * `claimInStore` in rate-limit-bucket.ts is: one call per signed-in request must neither feed the
 * shared breaker nor write a log line per failure. Failures are counted in
 * `civitai_trpc_caller_limit_store_failures_total`.
 *
 * Server-side calls made FOR a signed-in viewer (page prefetches, `/api/page-data/*`, which build
 * `cache: null` contexts) are counted like any other: they serve the viewer's own requests, so
 * exempting them would let a script read through them uncounted. A call with no user (a job) is
 * not counted.
 *
 * Exempt: moderators (as `rateLimit()` exempts them), and dev, test and preview (as
 * `rateLimit()`; preview shares a few CI smoke accounts).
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
 * Each caller limit sits well above the heaviest signed-in users and well below a script; the
 * sizing data is in civitai#11904. The account limit is twice the caller limit, so a second key
 * or a key beside a session cannot double an account's budget.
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

/**
 * How long the enforcing count may wait on the store before the call is admitted uncounted:
 * `TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS`, read per call.
 */
const enforceDeadlineMs = () => env.TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS;
/** The same for a log-only count, which runs off the request path. */
const LOG_DEADLINE_MS = 1000;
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
 * Counts one call and answers every counter's total. ARGV holds three values per key, in KEYS
 * order: its TTL in seconds, its limit, and its scope (`c` caller, `a` account).
 *
 * The caller's own counters are added to first. If any of them is now over its limit, the call is
 * one an enforced limit refuses, so the account's counters are left alone and answered as 0: a
 * runaway key cannot use up its account's budget with calls that are refused anyway, and a call
 * that did not count against the account is never reported over the account's limit. A counter's
 * TTL is set by the call that creates it, in the same script, so no counter is left without one.
 */
export const CALLER_LIMIT_SCRIPT = `
local out = {}
local over = false
for i, key in ipairs(KEYS) do
  if ARGV[3 * i] == 'c' then
    local c = redis.call('INCR', key)
    if c == 1 then redis.call('EXPIRE', key, tonumber(ARGV[3 * i - 2])) end
    if c > tonumber(ARGV[3 * i - 1]) then over = true end
    out[i] = c
  end
end
for i, key in ipairs(KEYS) do
  if ARGV[3 * i] == 'a' then
    if over then
      out[i] = 0
    else
      local c = redis.call('INCR', key)
      if c == 1 then redis.call('EXPIRE', key, tonumber(ARGV[3 * i - 2])) end
      out[i] = c
    end
  end
end
return out
`;

/** The script's ARGV for `counters`: see CALLER_LIMIT_SCRIPT. */
export function callerLimitScriptArgs(counters: readonly CallerLimitCounter[]): string[] {
  return counters.flatMap((c) => [
    String(c.windowSeconds + COUNTER_TTL_SLACK_SECONDS),
    String(c.max),
    c.scope === 'caller' ? 'c' : 'a',
  ]);
}

class CallerLimitDeadlineError extends Error {}

/** Rejects after `ms`; the call itself runs on, with a handler so its late rejection is quiet. */
function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CallerLimitDeadlineError()), ms);
  });
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer));
}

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
export async function countCallerCall({
  subject,
  path,
  mode,
  nowMs = Date.now(),
  deadlineMs = mode === 'enforce' ? enforceDeadlineMs() : LOG_DEADLINE_MS,
}: {
  subject: CallerSubject;
  path: string;
  mode: Exclude<CallerRateLimitMode, 'off'>;
  nowMs?: number;
  deadlineMs?: number;
}): Promise<CallerLimitVerdict> {
  let reply: unknown;
  let counters: CallerLimitCounter[] = [];
  try {
    counters = callerLimitCounters(subject, path, nowMs);
    reply = await withDeadline(
      Promise.resolve().then(() =>
        redis.eval(CALLER_LIMIT_SCRIPT, {
          keys: counters.map((c) => c.key) as never,
          arguments: callerLimitScriptArgs(counters),
        })
      ),
      deadlineMs
    );
  } catch (error) {
    countTrpcCallerLimitStoreFailure(
      mode,
      error instanceof CallerLimitDeadlineError ? 'timeout' : 'error'
    );
    return { limited: false };
  }
  try {
    if (!Array.isArray(reply) || reply.length !== counters.length) {
      countTrpcCallerLimitStoreFailure(mode, 'bad_reply');
      return { limited: false };
    }
    const nowSec = Math.floor(nowMs / 1000);
    let retryAfterSeconds = 0;
    counters.forEach((counter, i) => {
      const count = Number(reply[i]);
      if (!Number.isFinite(count) || count <= counter.max) return;
      // The first call over is the one that logs, so a script logs once per window, not per call.
      const crossed = count === counter.max + 1;
      reportOver(subject, counter, path, mode, crossed);
      retryAfterSeconds = Math.max(retryAfterSeconds, Math.max(1, counter.windowEndsAt - nowSec));
    });
    return retryAfterSeconds > 0 ? { limited: true, retryAfterSeconds } : { limited: false };
  } catch {
    return { limited: false };
  }
}

function reportOver(
  subject: CallerSubject,
  counter: CallerLimitCounter,
  path: string,
  mode: Exclude<CallerRateLimitMode, 'off'>,
  crossed: boolean
) {
  countTrpcCallerLimited(
    { group: counter.group, caller: subject.kind, scope: counter.scope, mode },
    crossed
  );
  if (!crossed) return;
  try {
    // Ids only: never the key, a token, an email or an address. Under `payload`, since the main
    // dataset drops a top-level key it has no field for (no-new-axiom-field.test.ts).
    void logToAxiom({
      name: 'trpc-caller-rate-limit',
      type: 'warning',
      message: `${subject.kind} over the ${counter.group} ${counter.scope} limit (${mode})`,
      payload: {
        mode,
        group: counter.group,
        scope: counter.scope,
        callerKind: subject.kind,
        limit: counter.max,
        windowSeconds: counter.windowSeconds,
        path,
        userId: subject.userId,
        apiKeyId: subject.apiKeyId ?? null,
        apiKeyType: subject.apiKeyType ?? null,
        oauthClientId: subject.oauthClientId ?? null,
      },
    });
  } catch {
    // logging never fails a request
  }
}

/** The middleware body. `next` runs unless an enforced limit refuses the call. */
export async function runCallerRateLimit<T>({
  ctx,
  path,
  next,
}: {
  ctx: CallerContext;
  path: string;
  next: () => Promise<T>;
}): Promise<T> {
  if (isDev || isTest || isPreview) return next();
  const subject = callerLimitSubject(ctx);
  if (!subject) return next();
  const mode = callerRateLimitMode();
  if (mode === 'off') return next();
  if (mode === 'log') {
    // Off the request path: the call never waits on the store.
    void countCallerCall({ subject, path, mode });
    return next();
  }
  const verdict = await countCallerCall({ subject, path, mode });
  if (verdict.limited)
    throwRateLimited(rateLimitMetaFor(verdict.retryAfterSeconds), CALLER_RATE_LIMIT_MESSAGE);
  return next();
}
