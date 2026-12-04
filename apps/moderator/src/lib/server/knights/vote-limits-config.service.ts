import { REDIS_SYS_KEYS } from '@civitai/redis';
import {
  mergeNewOrderConfig,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  newOrderConfigPatchSchema,
  type NewOrderVoteLimits,
} from '@civitai/shared/new-order-config';
import { recordModActivity } from '../mod-activity';
import { getSysRedis } from '../redis';
import { configAuditActivity, getLastConfigChange, type ConfigChange } from './config-audit';

/**
 * The page owns the three vote limits; every other stored field, the abuse scan's included, is carried over on save. No
 * compare-and-set: the main-app endpoint writes the same key without one, so the last save wins and the audit row
 * records it.
 */
export const VOTE_LIMITS_AUDIT_ENTITY = {
  type: 'NewOrderConfig',
  id: 1,
  activity: 'new-order.config.update',
} as const;

const LIMIT_KEYS = ['perMinute', 'perHour', 'perDay'] as const;
const LIMIT_LABELS: Record<(typeof LIMIT_KEYS)[number], string> = {
  perMinute: 'Votes per minute',
  perHour: 'Votes per hour',
  perDay: 'Votes per day',
};

export type VoteLimitsSettings = {
  /** False when the key is absent: the games run on the defaults. */
  stored: boolean;
  limits: NewOrderVoteLimits;
};

export type VoteLimitsSaveOutcome = { ok: true; changed: boolean } | { ok: false; error: string };

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** The limits of a stored config; a missing one is the default. */
function ownedFields(value: unknown): Omit<VoteLimitsSettings, 'stored'> {
  const stored = asObject(value);
  return {
    limits: {
      perMinute: isLimit(stored.perMinute)
        ? stored.perMinute
        : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perMinute,
      perHour: isLimit(stored.perHour) ? stored.perHour : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour,
      perDay: isLimit(stored.perDay) ? stored.perDay : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perDay,
    },
  };
}

export async function getVoteLimitsSettings(): Promise<VoteLimitsSettings> {
  const raw = await getSysRedis().packed.get(REDIS_SYS_KEYS.NEW_ORDER.CONFIG);
  return { stored: raw !== null && raw !== undefined, ...ownedFields(raw) };
}

export const getLastVoteLimitsChange = (): Promise<ConfigChange<
  Omit<VoteLimitsSettings, 'stored'>
> | null> => getLastConfigChange(VOTE_LIMITS_AUDIT_ENTITY, ownedFields);

/**
 * The form's input: every limit as a whole number of at least 1. A limit has no "default" here: the old game denies
 * every vote when a stored config lacks one. A blank or non-numeric value is refused rather than read as 0.
 */
function checkInput(
  input: unknown
): { ok: true; limits: NewOrderVoteLimits } | { ok: false; error: string } {
  const limitsIn = asObject(asObject(input).limits);
  const limits = {} as NewOrderVoteLimits;
  for (const key of LIMIT_KEYS) {
    const value = limitsIn[key];
    if (!isLimit(value))
      return { ok: false, error: `${LIMIT_LABELS[key]} must be a whole number of at least 1.` };
    limits[key] = value;
  }
  const parsed = newOrderConfigPatchSchema.safeParse(limits);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join('.')}: ${issue.message}` };
  }
  return { ok: true, limits };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Saves the limits over the stored config. */
export async function saveVoteLimitsConfig(
  input: unknown,
  moderatorId: number
): Promise<VoteLimitsSaveOutcome> {
  const checked = checkInput(input);
  if (!checked.ok) return checked;

  const redis = getSysRedis();
  const key = REDIS_SYS_KEYS.NEW_ORDER.CONFIG;
  // A failed read throws: saving over an unread value would drop the fields this page does not own.
  const raw = await redis.packed.get(key);
  const next = mergeNewOrderConfig(raw, checked.limits);

  const before = ownedFields(raw);
  const after = ownedFields(next);
  // A stored value missing a usable limit is written even when the form matches what the page shows: the page fills
  // the default in, but the old game denies every vote until the key carries all three.
  const storedLimitsUsable = LIMIT_KEYS.every((limitKey) => isLimit(asObject(raw)[limitKey]));
  if (storedLimitsUsable && sameJson(before, after)) return { ok: true, changed: false };

  await redis.packed.set(key, next);
  await recordModActivity({
    userId: moderatorId,
    entityType: VOTE_LIMITS_AUDIT_ENTITY.type,
    entityId: VOTE_LIMITS_AUDIT_ENTITY.id,
    activity: configAuditActivity(
      VOTE_LIMITS_AUDIT_ENTITY,
      raw ? before.limits : null,
      after.limits
    ),
  });
  return { ok: true, changed: true };
}
