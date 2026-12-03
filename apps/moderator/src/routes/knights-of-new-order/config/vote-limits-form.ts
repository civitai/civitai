import { z } from 'zod';
import {
  AUTO_SMITE_FIELD,
  FLAG_KEYS,
  LIMIT_KEYS,
  LIMIT_ROWS,
  SMITE_CONFIRM_FIELD,
  SMITE_KEYS,
  THRESHOLD_ROWS,
  thresholdDefaultField,
  type LimitKey,
  type ThresholdKey,
} from './vote-limits-draft';

const limit = (label: string) =>
  z
    .string({ error: `${label} is required.` })
    .transform((text) => text.trim().replaceAll(',', ''))
    .refine((text) => /^\d+$/.test(text) && Number(text) >= 1, {
      message: `${label} must be a whole number of at least 1.`,
    })
    .transform(Number);

const threshold = (label: string) =>
  z
    .string()
    .transform((text) => text.trim())
    .refine((text) => /^\d+(\.\d+)?$/.test(text), {
      message: `${label} must be a number. Reset it to use the default.`,
    })
    .transform(Number)
    .optional();

const THRESHOLD_KEYS = [...FLAG_KEYS, ...SMITE_KEYS];

const voteLimitsForm = z.object({
  ...(Object.fromEntries(LIMIT_KEYS.map((key) => [key, limit(LIMIT_ROWS[key].label)])) as Record<
    LimitKey,
    ReturnType<typeof limit>
  >),
  ...(Object.fromEntries(
    THRESHOLD_KEYS.map((key) => [key, threshold(THRESHOLD_ROWS[key].label)])
  ) as Record<ThresholdKey, ReturnType<typeof threshold>>),
  [AUTO_SMITE_FIELD]: z
    .enum(['true', 'false'], { error: 'Auto-smite must be on or off.' })
    .transform((value) => value === 'true'),
});

export type VoteLimitsInput = {
  limits: Record<LimitKey, number>;
  abuseDetection: Partial<Record<ThresholdKey, number | null>>;
  autoSmiteAbusers: boolean;
};

/**
 * The service input from the posted form: every limit (a blank one is refused, never read as 0), each posted threshold
 * as a number or `null` for a reset, and the switch. Bounds are the service's, through the shared schema.
 */
export function parseVoteLimitsForm(
  form: FormData
): { ok: true; input: VoteLimitsInput; confirmed: boolean } | { ok: false; error: string } {
  const parsed = voteLimitsForm.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input.' };
  const data = parsed.data;
  const abuseDetection: VoteLimitsInput['abuseDetection'] = {};
  for (const key of THRESHOLD_KEYS) {
    if (form.get(thresholdDefaultField(key)) === 'true') abuseDetection[key] = null;
    else if (data[key] !== undefined) abuseDetection[key] = data[key];
  }
  return {
    ok: true,
    input: {
      limits: { perMinute: data.perMinute, perHour: data.perHour, perDay: data.perDay },
      abuseDetection,
      autoSmiteAbusers: data[AUTO_SMITE_FIELD],
    },
    confirmed: form.get(SMITE_CONFIRM_FIELD) === 'true',
  };
}
