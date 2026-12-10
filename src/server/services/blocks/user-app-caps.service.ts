import type { SessionUser } from '~/types/session';
import { BLOCK_CONSENT_BUDGET_MAX_PER_DAY } from '~/shared/constants/block-scope.constants';
import type { AppUsageLimitId } from '~/shared/constants/app-usage-limits';
import type { UsageLimitConfig } from '~/shared/constants/usage-limits';
import {
  defaultUsageLimitConfig,
  getUsageLimitDef,
  resolveUsageLimitValues,
  usageLimitTiers,
} from '~/shared/constants/usage-limits';

export type UserAppCaps = {
  /** The daily app Buzz cap enforced now: the plan's, or `optInBuzzPerDay` once opted in today. */
  buzzPerDay: number;
  /** The daily app Buzz cap of the viewer's membership tier. */
  planBuzzPerDay: number;
  /** What `buzzPerDay` rises to after opting in: `OPT_IN_MULTIPLIER` times the plan's cap. */
  optInBuzzPerDay: number;
  /** Whether the viewer opted in to continue on their own Buzz for this UTC day. */
  optedIn: boolean;
  /** Storage one user may hold in one app. */
  docBytes: number;
  docCount: number;
};

/** The registry entries (`usage-limits.ts`) that hold the per-tier values. */
export const USER_APP_CAP_IDS = {
  buzzPerDay: 'apps.buzz-daily',
  docBytes: 'apps.storage-bytes',
  docCount: 'apps.storage-docs',
} as const;

/**
 * Opting in to continue on your own Buzz raises the daily cap to this multiple of the viewer's
 * tier cap for the rest of the UTC day. Applied to the RESOLVED cap, so a cap override carries
 * through.
 */
export const OPT_IN_MULTIPLIER = 2;

type PlanCaps = Omit<UserAppCaps, 'buzzPerDay' | 'optedIn'>;

/**
 * One cap for one tier under `config`. Only the tier rule applies: these entries carry no Creator
 * Score tiers, and `disabled` is ignored (the registry refuses it for these entries anyway), so a
 * cap is always a number.
 */
function capFor(config: UsageLimitConfig, id: string, tier: string | null | undefined): number {
  const values = config.get(id) ?? getUsageLimitDef(id);
  return resolveUsageLimitValues(values, { tier }).limit;
}

/** The plan caps of `tier` (no tier, or an unknown one, reads as free). Pure. */
export function planCapsForTier(
  config: UsageLimitConfig,
  tier: string | null | undefined
): PlanCaps {
  const planBuzzPerDay = capFor(config, USER_APP_CAP_IDS.buzzPerDay, tier);
  return {
    planBuzzPerDay,
    optInBuzzPerDay: planBuzzPerDay * OPT_IN_MULTIPLIER,
    docBytes: capFor(config, USER_APP_CAP_IDS.docBytes, tier),
    docCount: capFor(config, USER_APP_CAP_IDS.docCount, tier),
  };
}

/** The lowest value every cap takes across all tiers: what a failed user read serves. */
export function strictestPlanCaps(config: UsageLimitConfig): PlanCaps {
  const all = usageLimitTiers.map((tier) => planCapsForTier(config, tier));
  const min = (pick: (c: PlanCaps) => number) => Math.min(...all.map(pick));
  const planBuzzPerDay = min((c) => c.planBuzzPerDay);
  return {
    planBuzzPerDay,
    optInBuzzPerDay: planBuzzPerDay * OPT_IN_MULTIPLIER,
    docBytes: min((c) => c.docBytes),
    docCount: min((c) => c.docCount),
  };
}

export type UserAppCapsDeps = {
  getConfig?: () => Promise<UsageLimitConfig>;
  /** The user's session, whose `tier` is the membership tier every per-tier limit reads. */
  getSessionUser?: (userId: number) => Promise<SessionUser | null>;
  isOptInEnabled?: (user: SessionUser) => Promise<boolean>;
  readOptIn?: (userId: number) => Promise<boolean>;
};

const defaults: Required<UserAppCapsDeps> = {
  getConfig: async () =>
    (await import('~/server/services/usage-limit-config.service')).getUsageLimitConfig(),
  getSessionUser: async (userId) =>
    ((await (
      await import('~/server/auth/session-client')
    ).sessionClient.getSessionUserById(userId)) as SessionUser | null) ?? null,
  isOptInEnabled: async (user) =>
    (await import('~/server/services/app-blocks-flag')).isAppLimitsUpgradePromptEnabled({ user }),
  readOptIn: async (userId) => {
    const [{ redis }, { buzzOptInRedisKey }] = await Promise.all([
      import('~/server/redis/client'),
      import('~/server/services/blocks/block-buzz-cap'),
    ]);
    return (await redis.get(buzzOptInRedisKey(userId))) === '1';
  },
};

/**
 * The usage-limit config and the user (null when it could not be read). Never throws: a failed
 * config read serves the code defaults.
 */
async function resolveSubject(
  userId: number,
  d: Required<UserAppCapsDeps>
): Promise<{ config: UsageLimitConfig; user: SessionUser | null }> {
  let config: UsageLimitConfig = defaultUsageLimitConfig;
  try {
    config = await d.getConfig();
  } catch {
    config = defaultUsageLimitConfig;
  }
  let user: SessionUser | null;
  try {
    user = await d.getSessionUser(userId);
  } catch {
    user = null;
  }
  return { config, user };
}

/**
 * The plan caps of the user's tier, and the user (null when it could not be read, which serves
 * the strictest tier's caps). No opt-in lookup. Never throws: a failed config read serves the
 * code defaults.
 */
async function resolvePlan(
  userId: number,
  d: Required<UserAppCapsDeps>
): Promise<{ plan: PlanCaps; user: SessionUser | null }> {
  const { config, user } = await resolveSubject(userId, d);
  if (!user) return { plan: strictestPlanCaps(config), user: null };
  return { plan: planCapsForTier(config, user.tier), user };
}

/**
 * The daily Buzz cap an OAuth app is held to when the user's consent sets none: the `apps.buzz-daily`
 * plan cap of the user's tier, with no opt-in. Pass `user` when the caller already holds it; else it
 * is read. Never throws: a failed config read serves the code defaults, and a failed or empty user
 * read serves the strictest tier's cap. The one tier read for the OAuth default (bearer lookup and
 * the consent mirror both call it).
 */
export async function oauthDefaultBuzzPerDay(
  userId: number,
  deps: UserAppCapsDeps & { user?: { tier?: string | null } | null } = {}
): Promise<number> {
  const d = { ...defaults, ...deps };
  if (deps.user) {
    const { config } = await resolveSubject(userId, { ...d, getSessionUser: async () => null });
    return positiveOr(planCapsForTier(config, deps.user.tier).planBuzzPerDay, deps.user.tier);
  }
  const { plan, user } = await resolvePlan(userId, d);
  return positiveOr(plan.planBuzzPerDay, user?.tier);
}

/**
 * `oauthDefaultBuzzPerDay` for a value that is STORED (the consent mirror). A failed or empty user
 * read gives `BLOCK_CONSENT_BUDGET_MAX_PER_DAY` instead of the strictest tier's cap, so a
 * transient error never stores a lower tier's cap; that ceiling is at or below every tier's code
 * default.
 */
export async function oauthStoredBuzzPerDay(
  userId: number,
  deps: UserAppCapsDeps = {}
): Promise<number> {
  const d = { ...defaults, ...deps };
  const { plan, user } = await resolvePlan(userId, d);
  if (!user) return BLOCK_CONSENT_BUDGET_MAX_PER_DAY;
  return positiveOr(plan.planBuzzPerDay, user.tier);
}

/**
 * A cap of 0 (or less) reads as "no cap" downstream (spend checks skip a rule with no limit), so a
 * tier configured that way gets the code default for that tier instead.
 */
function positiveOr(planBuzzPerDay: number, tier: string | null | undefined): number {
  if (planBuzzPerDay > 0) return planBuzzPerDay;
  return planCapsForTier(defaultUsageLimitConfig, tier).planBuzzPerDay;
}

/** How many sleeping (hibernated) apps, and how many archive bytes, one user may keep. */
export type SleepingAppLimits = { apps: number; bytes: number };

export const SLEEPING_APP_LIMIT_IDS = {
  apps: 'apps.sleeping-count',
  bytes: 'apps.sleeping-bytes',
} as const;

/** The sleeping-app limits of `tier` (no tier, or an unknown one, reads as free). Pure. */
export function sleepingLimitsForTier(
  config: UsageLimitConfig,
  tier: string | null | undefined
): SleepingAppLimits {
  return {
    apps: capFor(config, SLEEPING_APP_LIMIT_IDS.apps, tier),
    bytes: capFor(config, SLEEPING_APP_LIMIT_IDS.bytes, tier),
  };
}

/**
 * One user's sleeping-app limits, from their membership tier, through the same resolution as the
 * other `apps.*` caps (overridable from the `usage-limits` KeyValue row). Never throws: a failed
 * or empty user read serves the strictest tier's limits.
 */
export async function sleepingAppLimits(
  userId: number,
  deps: UserAppCapsDeps = {}
): Promise<SleepingAppLimits> {
  const { config, user } = await resolveSubject(userId, { ...defaults, ...deps });
  if (user) return sleepingLimitsForTier(config, user.tier);
  const all = usageLimitTiers.map((tier) => sleepingLimitsForTier(config, tier));
  return {
    apps: Math.min(...all.map((l) => l.apps)),
    bytes: Math.min(...all.map((l) => l.bytes)),
  };
}

/**
 * One user's app-platform caps: Buzz spent through apps per UTC day, and document storage per
 * app, from their membership tier (`SessionUser.tier`, the tier the account Limits section and
 * every other per-tier limit read). Per USER, not the per-APP `spendTier` caps in
 * `app-cap-limits.service.ts`.
 *
 * THE one source: the blocks router's daily Buzz reservation, the doc store's per-user ceiling
 * (through `docStoreUserLimits`, the same plan resolution without the opt-in) and the account
 * Limits section all read it, so what a user is shown is what is enforced
 * (`__tests__/user-app-caps.seam.test.ts` pins the callers). The per-tier values are the
 * `apps.*` entries of the usage-limit registry, overridable from the `usage-limits` KeyValue row.
 *
 * The opt-in is read record-first: one Redis GET, and the flag is evaluated only when a record
 * exists (one is written only while the flag is on), so a viewer who never opted in costs no
 * flag evaluation. With the flag since turned off, a record is ignored.
 *
 * Never throws. A failed config read serves the code defaults; a failed or empty user read
 * serves the strictest caps of any tier, with no opt-in; a failed opt-in read is "not opted in".
 */
export async function resolveUserAppCaps(
  userId: number,
  deps: UserAppCapsDeps = {}
): Promise<UserAppCaps> {
  const d = { ...defaults, ...deps };
  const { plan, user } = await resolvePlan(userId, d);
  let optedIn = false;
  if (user) {
    try {
      optedIn = (await d.readOptIn(userId)) && (await d.isOptInEnabled(user));
    } catch {
      optedIn = false;
    }
  }
  return { ...plan, buzzPerDay: optedIn ? plan.optInBuzzPerDay : plan.planBuzzPerDay, optedIn };
}

/**
 * The doc store's per-user ceiling (`DocStoreDeps.userLimits`): the same plan resolution as
 * `resolveUserAppCaps`, with no opt-in lookup at all (storage has no opt-in), so it makes no
 * Redis read and no flag evaluation.
 */
export async function docStoreUserLimits(
  userId: number,
  deps: UserAppCapsDeps = {}
): Promise<{ userBytes: number; userDocs: number }> {
  const { plan } = await resolvePlan(userId, { ...defaults, ...deps });
  return { userBytes: plan.docBytes, userDocs: plan.docCount };
}

/**
 * One user's limit for an App Platform registry entry (`app-usage-limits.ts`) that its enforcing
 * service counts itself: the code default, or the `usage-limits` KeyValue override. The one place
 * those services read their limit, so what an override sets is what is enforced.
 *
 * A limit with no score or tier rule (every code default) is the same for everyone, so it is
 * resolved without reading the user. With one, `user` is resolved as `SessionUser.tier` and the
 * Creator Score in its `meta`: pass the session user where the caller has it; given only an id,
 * the session is read, and a failed read serves the lowest value any tier gets. A DISABLED
 * product limit is `Infinity` (not enforced); an abuse limit cannot be disabled (the registry
 * refuses the override). Never throws: a failed config read serves the code defaults.
 */
export async function resolveUserAppLimit(
  id: AppUsageLimitId,
  user: SessionUser | number | null,
  deps: Pick<UserAppCapsDeps, 'getConfig' | 'getSessionUser'> = {}
): Promise<number> {
  const d = { ...defaults, ...deps };
  let config: UsageLimitConfig = defaultUsageLimitConfig;
  try {
    config = await d.getConfig();
  } catch {
    config = defaultUsageLimitConfig;
  }
  const values = config.get(id) ?? getUsageLimitDef(id);
  if (values.disabled) return Number.POSITIVE_INFINITY;
  if (!values.byTier && !values.byScore?.length) return values.base;
  let subject: SessionUser | null = null;
  if (typeof user === 'number') {
    try {
      subject = await d.getSessionUser(user);
    } catch {
      subject = null;
    }
  } else {
    subject = user;
  }
  if (subject) return resolveUsageLimitValues(values, subject).limit;
  return Math.min(
    ...usageLimitTiers.map((tier) => resolveUsageLimitValues(values, { tier }).limit)
  );
}
