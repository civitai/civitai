import { REDIS_SYS_KEYS } from '@civitai/redis';
import {
  mergeNewOrderConfig,
  NEW_ORDER_ABUSE_DETECTION_DEFAULTS,
  NEW_ORDER_VOTE_LIMIT_DEFAULTS,
  newOrderConfigPatchSchema,
  type NewOrderAbuseDetection,
  type NewOrderAbuseDetectionKey,
  type NewOrderVoteLimits,
} from '@civitai/shared/new-order-config';
import { recordModActivity } from '../mod-activity';
import { getSysRedis } from '../redis';
import { configAuditActivity, getLastConfigChange, type ConfigChange } from './config-audit';

/**
 * The vote limits and the old game's abuse scan, from the `new-order:config` system-store value. The page owns these
 * fields only; every other stored field (pool quotas and the like) is carried over on save. No compare-and-set: the
 * main-app endpoint writes the same key without one, so the last save wins and the audit row records it.
 */
export const VOTE_LIMITS_AUDIT_ENTITY = {
  type: 'NewOrderConfig',
  id: 1,
  activity: 'new-order.config.update',
} as const;

const ABUSE_KEYS = Object.keys(NEW_ORDER_ABUSE_DETECTION_DEFAULTS) as NewOrderAbuseDetectionKey[];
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
  /** Only the thresholds that are stored; a missing one runs on its default. */
  abuseDetection: Partial<NewOrderAbuseDetection>;
  autoSmiteAbusers: boolean;
};

export type VoteLimitsSaveOutcome = { ok: true; changed: boolean } | { ok: false; error: string };

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** What the page shows of a stored config: its limits (a missing one is the default), thresholds and the switch. */
function ownedFields(value: unknown): Omit<VoteLimitsSettings, 'stored'> {
  const stored = asObject(value);
  const detection = asObject(stored.abuseDetection);
  const abuseDetection: Partial<NewOrderAbuseDetection> = {};
  for (const key of ABUSE_KEYS) {
    const n = detection[key];
    if (typeof n === 'number' && Number.isFinite(n)) abuseDetection[key] = n;
  }
  return {
    limits: {
      perMinute: isLimit(stored.perMinute)
        ? stored.perMinute
        : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perMinute,
      perHour: isLimit(stored.perHour) ? stored.perHour : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perHour,
      perDay: isLimit(stored.perDay) ? stored.perDay : NEW_ORDER_VOTE_LIMIT_DEFAULTS.perDay,
    },
    abuseDetection,
    autoSmiteAbusers: stored.autoSmiteAbusers === true,
  };
}

/** The owned fields laid out as the stored config, so the audit row reads back through `ownedFields`. */
const storedShape = ({
  limits,
  abuseDetection,
  autoSmiteAbusers,
}: Omit<VoteLimitsSettings, 'stored'>) => ({
  ...limits,
  autoSmiteAbusers,
  abuseDetection,
});

export async function getVoteLimitsSettings(): Promise<VoteLimitsSettings> {
  const raw = await getSysRedis().packed.get(REDIS_SYS_KEYS.NEW_ORDER.CONFIG);
  return { stored: raw !== null && raw !== undefined, ...ownedFields(raw) };
}

export const getLastVoteLimitsChange = (): Promise<ConfigChange<
  Omit<VoteLimitsSettings, 'stored'>
> | null> => getLastConfigChange(VOTE_LIMITS_AUDIT_ENTITY, ownedFields);

type CheckedInput =
  | {
      ok: true;
      limits: NewOrderVoteLimits;
      set: Partial<NewOrderAbuseDetection>;
      clear: NewOrderAbuseDetectionKey[];
      autoSmiteAbusers: boolean;
    }
  | { ok: false; error: string };

/**
 * The form's input: every limit as a whole number of at least 1 (a limit has no "default" here: the old game denies
 * every vote when a stored config lacks one), each threshold a number or `null` to remove it, and the switch. A blank
 * or non-numeric value is refused rather than read as 0.
 */
function checkInput(input: unknown): CheckedInput {
  const body = asObject(input);
  const limitsIn = asObject(body.limits);
  const limits = {} as NewOrderVoteLimits;
  for (const key of LIMIT_KEYS) {
    const value = limitsIn[key];
    if (!isLimit(value))
      return { ok: false, error: `${LIMIT_LABELS[key]} must be a whole number of at least 1.` };
    limits[key] = value;
  }
  const detectionIn = asObject(body.abuseDetection);
  const set: Partial<NewOrderAbuseDetection> = {};
  const clear: NewOrderAbuseDetectionKey[] = [];
  for (const key of ABUSE_KEYS) {
    if (!(key in detectionIn)) continue;
    const value = detectionIn[key];
    if (value === null) clear.push(key);
    else if (typeof value === 'number' && Number.isFinite(value)) set[key] = value;
    else return { ok: false, error: `Enter a number for ${key}, or reset it to the default.` };
  }
  if (typeof body.autoSmiteAbusers !== 'boolean')
    return { ok: false, error: 'Auto-smite must be on or off.' };

  const parsed = newOrderConfigPatchSchema.safeParse({ ...limits, abuseDetection: set });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: `${issue.path.join('.')}: ${issue.message}` };
  }
  return { ok: true, limits, set, clear, autoSmiteAbusers: body.autoSmiteAbusers };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Saves the page's fields over the stored config. Turning auto-smite on, or changing any threshold while it is on,
 * needs `smiteConfirmed`: every threshold feeds who the old game's scan picks as a suspect, and so who it smites.
 */
export async function saveVoteLimitsConfig(
  input: unknown,
  moderatorId: number,
  { smiteConfirmed = false }: { smiteConfirmed?: boolean } = {}
): Promise<VoteLimitsSaveOutcome> {
  const checked = checkInput(input);
  if (!checked.ok) return checked;

  const redis = getSysRedis();
  const key = REDIS_SYS_KEYS.NEW_ORDER.CONFIG;
  // A failed read throws: saving over an unread value would drop the fields this page does not own.
  const raw = await redis.packed.get(key);
  const next = mergeNewOrderConfig(
    raw,
    {
      ...checked.limits,
      autoSmiteAbusers: checked.autoSmiteAbusers,
      ...(Object.keys(checked.set).length ? { abuseDetection: checked.set } : {}),
    },
    { clearAbuseDetection: checked.clear }
  );

  const before = ownedFields(raw);
  const after = ownedFields(next);
  // A stored value missing a usable limit is written even when the form matches what the page shows: the page fills
  // the default in, but the old game denies every vote until the key carries all three.
  const storedLimitsUsable = LIMIT_KEYS.every((limitKey) => isLimit(asObject(raw)[limitKey]));
  if (storedLimitsUsable && sameJson(before, after)) return { ok: true, changed: false };

  const smiteWidens =
    after.autoSmiteAbusers &&
    (!before.autoSmiteAbusers || !sameJson(before.abuseDetection, after.abuseDetection));
  if (smiteWidens && !smiteConfirmed)
    return {
      ok: false,
      error:
        'Confirm the change: it changes which players the old game’s abuse scan smites automatically.',
    };

  await redis.packed.set(key, next);
  await recordModActivity({
    userId: moderatorId,
    entityType: VOTE_LIMITS_AUDIT_ENTITY.type,
    entityId: VOTE_LIMITS_AUDIT_ENTITY.id,
    activity: configAuditActivity(
      VOTE_LIMITS_AUDIT_ENTITY,
      raw ? storedShape(before) : null,
      storedShape(after)
    ),
  });
  return { ok: true, changed: true };
}
