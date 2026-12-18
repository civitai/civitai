import { isDev, isPreview, isTest } from '~/env/other';
import { env } from '~/env/server';
import { FLIPT_FEATURE_FLAGS, getFliptVariantDetailSync } from '~/server/flipt/client';
import { logToAxiom } from '~/server/logging/client';
import {
  countTrpcCallerLimited,
  countTrpcCallerLimitStoreFailure,
} from '~/server/prom/trpc-caller-limit.metrics';
import { prefixCacheKey, redis } from '~/server/redis/client';
import { buildFliptContext } from '~/server/services/feature-flags.service';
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
 * Mode and limits come from ONE evaluation of the `trpc-caller-rate-limit` Flipt variant (see
 * FLIPT_FEATURE_FLAGS), made per call with the caller's user id as the entity and
 * `buildFliptContext(user, host)` as the context, so a flag rule can pick a site (the `domain`
 * property: the `domain-red` / `domain-green` segments) or a group of users (any segment on the
 * context, or a percentage of users). The mode is read from the matched variant's KEY:
 * - `off` or `off-…`: nothing is counted.
 * - log-only, the default (any other key, no match, or no answer): calls are counted off the
 *   request path (the call never waits on the store), and a call over a limit is counted in
 *   `civitai_trpc_caller_limited_calls_total` and never refused.
 * - `enforce` or `enforce-…`: the call waits on the count, and one over a limit is refused with
 *   TOO_MANY_REQUESTS carrying the retry meta (`Retry-After`).
 * The limits are read from the matched variant's ATTACHMENT (see `callerRateLimitsFromAttachment`):
 * each group and scope it names replaces that group and scope of CALLER_RATE_LIMITS. No
 * attachment, or one that is malformed in any part, leaves every limit at CALLER_RATE_LIMITS: a
 * bad attachment never lifts a limit and never throws. The mode never depends on the attachment.
 *
 * Two limits of a site or group rule, by design:
 * - The COUNTERS are per caller and per account, not per site or rule: a rule changes the ceiling a
 *   call is checked against, never which counter it adds to. A key calling two sites fills one
 *   counter, and a site with a lower ceiling refuses it on calls the other site made.
 * - The site is the request's host, which the caller chooses. A site staged more leniently (log, or
 *   higher limits) is open to any caller who points at that host, so it is a rollback or staging
 *   lever, not an exemption that keeps the other sites protected from that caller.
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
  'image.getResources',
]);

/**
 * Each caller limit sits well above the heaviest signed-in users and well below a script; the
 * sizing data is in civitai#11904. The account limit is twice the caller limit, so a second key
 * or a key beside a session cannot double an account's budget.
 */
export const CALLER_RATE_LIMITS: CallerRateLimits = {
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

export type CallerRateLimits = Record<
  CallerLimitGroup,
  Record<CallerLimitScope, readonly CallerLimitWindow[]>
>;

const LIMIT_GROUPS: readonly CallerLimitGroup[] = ['general', 'image_detail'];
const LIMIT_SCOPES: readonly CallerLimitScope[] = ['caller', 'account'];
/** Bounds on an attachment's windows: a counter's key and TTL come from its window. */
const MAX_WINDOW_SECONDS = 3600;
const MAX_WINDOWS_PER_SCOPE = 4;

function isWindow(value: unknown): value is CallerLimitWindow {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('max') || !keys.includes('windowSeconds')) return false;
  const { max, windowSeconds } = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(max) &&
    (max as number) >= 1 &&
    Number.isSafeInteger(windowSeconds) &&
    (windowSeconds as number) >= 1 &&
    (windowSeconds as number) <= MAX_WINDOW_SECONDS
  );
}

/** The limits a variant attachment's JSON sets, or `null` when it is malformed in any part. */
function parseCallerLimitAttachment(raw: string): CallerRateLimits | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const top = parsed as Record<string, unknown>;
  // `limits` is the only key: a misspelt one is malformed, not silently ignored.
  if (Object.keys(top).some((k) => k !== 'limits')) return null;
  const limits = top.limits;
  if (limits === undefined) return CALLER_RATE_LIMITS;
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) return null;
  const byGroup = limits as Record<string, unknown>;
  if (Object.keys(byGroup).some((g) => !LIMIT_GROUPS.includes(g as CallerLimitGroup))) return null;
  const out = {} as CallerRateLimits;
  for (const group of LIMIT_GROUPS) {
    const scopes = byGroup[group];
    if (scopes === undefined) {
      out[group] = CALLER_RATE_LIMITS[group];
      continue;
    }
    if (typeof scopes !== 'object' || scopes === null || Array.isArray(scopes)) return null;
    const byScope = scopes as Record<string, unknown>;
    if (Object.keys(byScope).some((k) => !LIMIT_SCOPES.includes(k as CallerLimitScope)))
      return null;
    const groupOut = {} as Record<CallerLimitScope, readonly CallerLimitWindow[]>;
    for (const scope of LIMIT_SCOPES) {
      const windows = byScope[scope];
      if (windows === undefined) {
        groupOut[scope] = CALLER_RATE_LIMITS[group][scope];
        continue;
      }
      // At least one window: an empty list would lift the limit, which only `off` may do.
      if (!Array.isArray(windows) || windows.length < 1 || windows.length > MAX_WINDOWS_PER_SCOPE)
        return null;
      if (!windows.every(isWindow)) return null;
      // Two windows of one length would share a counter key, and the call would add to it twice.
      if (new Set(windows.map((w) => w.windowSeconds)).size !== windows.length) return null;
      groupOut[scope] = Object.freeze(
        windows.map(({ max, windowSeconds }) => Object.freeze({ max, windowSeconds }))
      );
    }
    out[group] = Object.freeze(groupOut);
  }
  return Object.freeze(out);
}

/** Parsed attachments by their text: a few variants, each evaluated on every signed-in call. */
const attachmentLimitsCache = new Map<string, CallerRateLimits>();
const ATTACHMENT_CACHE_MAX = 64;

/**
 * The limits a `trpc-caller-rate-limit` variant attachment sets. Its JSON, every part optional:
 *
 *   { "limits": { "<general|image_detail>": { "<caller|account>": [{ "max": n, "windowSeconds": s }] } } }
 *
 * Each group and scope it names replaces that group and scope of CALLER_RATE_LIMITS whole; the
 * others keep theirs. No attachment (null, '', or the text 'null', which is what Flipt sends for a
 * variant that has none) answers CALLER_RATE_LIMITS, silently. One that is malformed in ANY part
 * (not JSON, an unknown key, an empty or over-long window list, a `max` or `windowSeconds` that
 * is not a positive integer, a window over an hour, two windows of one length) answers
 * CALLER_RATE_LIMITS too, but is logged once per process and ignored whole. Never throws.
 */
export function callerRateLimitsFromAttachment(raw: string | null | undefined): CallerRateLimits {
  if (!raw || raw === 'null') return CALLER_RATE_LIMITS;
  const cached = attachmentLimitsCache.get(raw);
  if (cached) return cached;
  let limits: CallerRateLimits | null = null;
  try {
    limits = parseCallerLimitAttachment(raw);
  } catch {
    limits = null;
  }
  if (!limits) {
    limits = CALLER_RATE_LIMITS;
    try {
      void logToAxiom({
        name: 'trpc-caller-rate-limit',
        type: 'error',
        message: 'Malformed trpc-caller-rate-limit variant attachment; using the default limits',
        payload: { attachment: raw.slice(0, 500) },
      });
    } catch {
      // logging never fails a request
    }
  }
  if (attachmentLimitsCache.size >= ATTACHMENT_CACHE_MAX) attachmentLimitsCache.clear();
  attachmentLimitsCache.set(raw, limits);
  return limits;
}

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
  /** The request, for its host: the flag's site rules read the host's domain. */
  req?: { headers?: { host?: string | string[] } };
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
  nowMs: number,
  limits: CallerRateLimits = CALLER_RATE_LIMITS
): CallerLimitCounter[] {
  const groups: CallerLimitGroup[] = IMAGE_DETAIL_PROCEDURES.has(path)
    ? ['general', 'image_detail']
    : ['general'];
  const nowSec = Math.floor(nowMs / 1000);
  const counters: CallerLimitCounter[] = [];
  for (const group of groups) {
    for (const scope of ['caller', 'account'] as const) {
      const bucket = scope === 'caller' ? subject.bucket : 'account';
      for (const { max, windowSeconds } of limits[group][scope]) {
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

export type CallerRateLimitSettings = { mode: CallerRateLimitMode; limits: CallerRateLimits };

const DEFAULT_SETTINGS: CallerRateLimitSettings = Object.freeze({
  mode: 'log',
  limits: CALLER_RATE_LIMITS,
});

/** A variant key's mode: `off`/`off-…` and `enforce`/`enforce-…`; anything else is log-only. */
export function callerRateLimitModeOfVariant(variantKey: string | null | undefined) {
  if (!variantKey) return 'log' as const;
  if (variantKey === 'off' || variantKey.startsWith('off-')) return 'off' as const;
  if (variantKey === 'enforce' || variantKey.startsWith('enforce-')) return 'enforce' as const;
  return 'log' as const;
}

/**
 * The `trpc-caller-rate-limit` mode and limits for one call, from one evaluation: entity = the
 * caller's user id, context = `buildFliptContext(user, host)`. No ctx evaluates as before this
 * change (no entity, no context), so only an all-users rule matches. Never throws: no answer, no
 * match or an error is log-only at CALLER_RATE_LIMITS.
 */
export function callerRateLimitSettings(ctx?: CallerContext): CallerRateLimitSettings {
  try {
    let detail;
    if (ctx) {
      const user = ctx.user ?? ctx.bannedUser;
      const rawHost = ctx.req?.headers?.host;
      const host = Array.isArray(rawHost) ? rawHost[0] : rawHost;
      detail = getFliptVariantDetailSync(
        FLIPT_FEATURE_FLAGS.TRPC_CALLER_RATE_LIMIT,
        user?.id != null ? String(user.id) : undefined,
        buildFliptContext(user, host)
      );
    } else {
      detail = getFliptVariantDetailSync(FLIPT_FEATURE_FLAGS.TRPC_CALLER_RATE_LIMIT);
    }
    if (!detail?.match) return DEFAULT_SETTINGS;
    return {
      mode: callerRateLimitModeOfVariant(detail.variantKey),
      limits: callerRateLimitsFromAttachment(detail.variantAttachment),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

/** The `trpc-caller-rate-limit` mode alone: see `callerRateLimitSettings`. */
export function callerRateLimitMode(ctx?: CallerContext): CallerRateLimitMode {
  return callerRateLimitSettings(ctx).mode;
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
  limits = CALLER_RATE_LIMITS,
  nowMs = Date.now(),
  deadlineMs = mode === 'enforce' ? enforceDeadlineMs() : LOG_DEADLINE_MS,
}: {
  subject: CallerSubject;
  path: string;
  mode: Exclude<CallerRateLimitMode, 'off'>;
  limits?: CallerRateLimits;
  nowMs?: number;
  deadlineMs?: number;
}): Promise<CallerLimitVerdict> {
  let reply: unknown;
  let counters: CallerLimitCounter[] = [];
  try {
    counters = callerLimitCounters(subject, path, nowMs, limits);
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
  const { mode, limits } = callerRateLimitSettings(ctx);
  if (mode === 'off') return next();
  if (mode === 'log') {
    // Off the request path: the call never waits on the store.
    void countCallerCall({ subject, path, mode, limits });
    return next();
  }
  const verdict = await countCallerCall({ subject, path, mode, limits });
  if (verdict.limited)
    throwRateLimited(rateLimitMetaFor(verdict.retryAfterSeconds), CALLER_RATE_LIMIT_MESSAGE);
  return next();
}
