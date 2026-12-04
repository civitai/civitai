import { z } from 'zod';
import { LIMIT_KEYS, LIMIT_ROWS, type LimitKey } from './vote-limits-draft';

const limit = (label: string) =>
  z
    .string({ error: `${label} is required.` })
    .transform((text) => text.trim().replaceAll(',', ''))
    .refine((text) => /^\d+$/.test(text) && Number(text) >= 1, {
      message: `${label} must be a whole number of at least 1.`,
    })
    .transform(Number);

const voteLimitsForm = z.object(
  Object.fromEntries(LIMIT_KEYS.map((key) => [key, limit(LIMIT_ROWS[key].label)])) as Record<
    LimitKey,
    ReturnType<typeof limit>
  >
);

export type VoteLimitsInput = { limits: Record<LimitKey, number> };

/** The service input from the posted form: every limit, a blank one refused rather than read as 0. */
export function parseVoteLimitsForm(
  form: FormData
): { ok: true; input: VoteLimitsInput } | { ok: false; error: string } {
  const parsed = voteLimitsForm.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    return { ok: false, error: parsed.error.issues[0]?.message ?? 'Invalid input.' };
  const { perMinute, perHour, perDay } = parsed.data;
  return { ok: true, input: { limits: { perMinute, perHour, perDay } } };
}
