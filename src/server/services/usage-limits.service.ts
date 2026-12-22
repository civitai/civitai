import type { NextApiRequest } from 'next';
import { usageLimitCounters } from '~/server/services/usage-limit-counters';
import { calendarWindow } from '~/server/utils/calendar-window';
import {
  resolveUsageLimit,
  resolveUsageLimitDisplay,
  resolveUsageLimitRules,
} from '~/server/services/usage-limit-config.service';
import { logToAxiom } from '~/server/logging/client';
import { getFeatureFlagsLazy, type FeatureFlagKey } from '~/server/services/feature-flags.service';
import { peekRateLimit } from '~/server/utils/rate-limit-bucket';
import type { RateLimit } from '~/server/utils/rate-limit-window';
import {
  getUsageLimitDef,
  isBucketCountable,
  usageLimitDefs,
  usageLimitReportsCounts,
  type UsageLimitDef,
  type UsageLimitDisplay,
  type UsageLimitId,
} from '~/shared/constants/usage-limits';
import { hasScope, TokenScope } from '~/shared/constants/token-scope.constants';
import type { SessionUser } from '~/types/session';

/** A scoped token reads its limits with either: an app that posts needs them without profile access. */
export const USAGE_LIMITS_SCOPES = [TokenScope.UserRead, TokenScope.MediaWrite] as const;

/**
 * The rows read from a rate-limit bucket: every entry that reports its counts and has its own
 * bucket (`bucketKey`, where `rateLimit()` counts every procedure using it), grouped by bucket so
 * each is read once. A calendar-window limit is listed through `usageLimitCounters` instead.
 */
const idsByBucket = new Map<string, UsageLimitId[]>();
for (const def of usageLimitDefs as readonly UsageLimitDef[]) {
  if (!def.bucketKey || !usageLimitReportsCounts(def) || !isBucketCountable(def.window)) continue;
  if (def.countedBy) continue;
  idsByBucket.set(def.bucketKey, [
    ...(idsByBucket.get(def.bucketKey) ?? []),
    def.id as UsageLimitId,
  ]);
}
const USAGE_LIMIT_BUCKETS = [...idsByBucket].map(([sharedKey, ids]) => ({ sharedKey, ids }));

const labelOf = (id: string) => getUsageLimitDef(id).label;

/** A row's window. A `standing` limit counts what is running now. */
export type UsageLimitWindow = UsageLimitDef['window']['type'];

export type UsageLimit = {
  id: string;
  area: string;
  label: string;
  /** `null` (with every count) for a caller the limit does not apply to: a moderator. */
  limit: number | null;
  used: number | null;
  remaining: number | null;
  /** A rolling window's length; `null` for a calendar window. */
  windowSeconds: number | null;
  window: UsageLimitWindow | null;
  /** When the caller can next use it, at the limit; `null` while `remaining > 0`. */
  nextAt: string | null;
  /** When every attempt in the window has aged out; a calendar window's next boundary. */
  resetAt: string | null;
  /** On the Usage page: with the others, or under "More limits". A `hidden` limit has no row. */
  display?: Exclude<UsageLimitDisplay, 'hidden'>;
};

/** A row before its display is resolved. */
type UsageLimitRow = Omit<UsageLimit, 'display'>;

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * The caller's standing against every product limit that applies to them now, read from the
 * caller's own buckets without recording anything. `ids` narrows the list; it can only remove
 * rows, never add a rule the caller is not under.
 */
export async function getUsageLimits({
  user,
  req,
  tokenScope,
  ids,
}: {
  user: SessionUser;
  req: NextApiRequest;
  /** The caller's credential scope; `TokenScope.Full` for a cookie session. */
  tokenScope: bigint;
  ids?: readonly string[];
}): Promise<{ limits: UsageLimit[] }> {
  // Null rows would tell a token that its user is a moderator, which `/api/v1/me` releases only
  // to a session or a UserRead token. Anyone else sees a moderator's rows as a regular user's.
  const showExemption =
    user.isModerator &&
    (tokenScope === TokenScope.Full || hasScope(tokenScope, TokenScope.UserRead));
  const wanted = ids && ids.length > 0 ? new Set(ids) : undefined;
  // Each bucket settles on its own: one unreadable bucket drops its rows, not the whole list.
  const byBucket = await Promise.allSettled(
    USAGE_LIMIT_BUCKETS.map(async ({ sharedKey, ids: bucketIds }): Promise<UsageLimitRow[]> => {
      // Resolve first, as `rateLimit()` does, so `ids` can only drop rows, never change a number.
      const rules: RateLimit[] = await resolveUsageLimitRules(bucketIds, user);
      const listed = rules.filter((rule) => rule.id && (!wanted || wanted.has(rule.id)));
      if (listed.length === 0) return [];
      // `rateLimit()` skips moderators, so nothing they do is recorded: report no limit.
      if (showExemption) return listed.map((rule) => unlimited(rule.id as string));
      const usages = await peekRateLimit({ rules: listed, sharedKey, user, req });
      return usages.map(({ rule, used, remaining, nextAt, resetAt }) => {
        const id = rule.id as string;
        return {
          id,
          area: getUsageLimitDef(id).area,
          label: labelOf(id),
          limit: rule.limit,
          used,
          remaining,
          windowSeconds: rule.period,
          window: getUsageLimitDef(id).window.type,
          nextAt: remaining > 0 ? null : iso(nextAt),
          resetAt: iso(resetAt),
        };
      });
    })
  );
  const failed = byBucket.flatMap((result, i) =>
    result.status === 'rejected' ? [{ bucket: USAGE_LIMIT_BUCKETS[i].sharedKey, result }] : []
  );
  if (failed.length)
    logToAxiom({
      type: 'error',
      name: 'usage-limits-row-read-failed',
      buckets: failed.length,
      bucket: failed[0].bucket,
      message: (failed[0].result.reason as Error)?.message,
    });
  const fromBuckets = byBucket.flatMap((result) =>
    result.status === 'fulfilled' ? result.value : []
  );
  const counted = await countedLimits(user, req, wanted);
  const order = (row: UsageLimit) => usageLimitDefs.findIndex((def) => def.id === row.id);
  const displays = await Promise.all(
    [...fromBuckets, ...counted].map(async (row) => ({
      row,
      display: await resolveUsageLimitDisplay(row.id),
    }))
  );
  // A limit on an action behind a flag the caller lacks is not theirs to see. Read as a regular user
  // when the credential may not learn the user is a moderator (as `showExemption` above), or a
  // moderators-only flag would tell it.
  const features = getFeatureFlagsLazy({
    user: showExemption ? user : { ...user, isModerator: false },
    req,
  });
  const flagged = (id: string) => {
    const flag = getUsageLimitDef(id).featureFlag as FeatureFlagKey | undefined;
    return !flag || !!features[flag];
  };
  const limits = displays
    .flatMap(({ row, display }) =>
      display === 'hidden' || !flagged(row.id) ? [] : [{ ...row, display }]
    )
    .sort((a, b) => order(a) - order(b));
  return { limits };
}

/**
 * Calendar-window and standing product limits counted by their own service (`usageLimitCounters`).
 * Moderators get real counts here: the enforcing service, not `rateLimit()`, decides who is exempt.
 */
async function countedLimits(
  user: SessionUser,
  req: NextApiRequest,
  wanted: Set<string> | undefined
): Promise<UsageLimitRow[]> {
  const now = Date.now();
  // Each counter settles on its own, as each bucket does: one failed read drops its row only.
  const rows = await Promise.allSettled(
    usageLimitDefs.map(async (def): Promise<UsageLimitRow | null> => {
      const counter = usageLimitCounters[def.id];
      const window = def.window;
      if (!counter || def.kind !== 'product') return null;
      if (window.type === 'rolling') return null;
      if (wanted && !wanted.has(def.id)) return null;
      const resolved = await resolveUsageLimit(def.id, user);
      if (!resolved.applies) return null;
      // A standing limit counts what is running now, however old; it frees when one ends, so it
      // has no reset time.
      const standing = window.type === 'standing';
      const { start, end } = standing
        ? { start: new Date(0), end: new Date(now) }
        : calendarWindow(window.type, now);
      const count = await counter({ user, req, start, end });
      if (count === null) return null;
      const { used, limit } =
        typeof count === 'number' ? { used: count, limit: resolved.limit } : count;
      const remaining = Math.max(0, limit - used);
      const resetAt = standing ? null : end.toISOString();
      return {
        id: def.id,
        area: def.area,
        label: def.label,
        limit,
        used,
        remaining,
        windowSeconds: null,
        window: window.type,
        nextAt: remaining > 0 ? null : resetAt,
        resetAt,
      };
    })
  );
  rows.forEach((result, i) => {
    if (result.status === 'rejected')
      logToAxiom({
        type: 'error',
        name: 'usage-limits-row-read-failed',
        payload: { counter: usageLimitDefs[i].id },
        message: (result.reason as Error)?.message,
      });
  });
  return rows.flatMap((result) =>
    result.status === 'fulfilled' && result.value ? [result.value] : []
  );
}

function unlimited(id: string): UsageLimitRow {
  return {
    id,
    area: getUsageLimitDef(id).area,
    label: labelOf(id),
    limit: null,
    used: null,
    remaining: null,
    windowSeconds: null,
    window: null,
    nextAt: null,
    resetAt: null,
  };
}
