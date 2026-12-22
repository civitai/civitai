import * as z from 'zod';

const positive = z.number().positive();
const count = z.number().int().positive();

/**
 * The thresholds, read from the `crucible-abuse-check` variant attachment. They are never committed:
 * a reader of this repo learns which signals exist, not where they fire.
 */
export const crucibleAbuseCheckConfig = z.object({
  /** An entrant is young when its account was created less than this before its first entry. */
  youngAccountHours: positive,
  /** How many of the top-ranked entries the main signal reads. */
  topN: count,
  /** Distinct young entrants among the top N entries at which the main signal files. */
  minYoungInTopN: count,
  /** Creation burst: entrant accounts created inside one window of this length. */
  burstWindowHours: positive,
  minBurst: count,
  /** Entries per young account, over at least `minYoungAccounts` young entrants. */
  minYoungAccounts: count,
  minEntriesPerYoung: positive,
  /** Entrants sharing one registration IP, or one uncommon email domain. */
  minIpCluster: count,
  minDomainCluster: count,
});
export type CrucibleAbuseCheckConfig = z.infer<typeof crucibleAbuseCheckConfig>;

export type ConfigResult =
  | { ok: true; config: CrucibleAbuseCheckConfig }
  | { ok: false; error: string };

export function parseConfig(raw: string | null | undefined): ConfigResult {
  if (!raw) return { ok: false, error: 'the variant has no attachment' };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'the attachment is not valid JSON' };
  }
  const parsed = crucibleAbuseCheckConfig.safeParse(json);
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  return { ok: true, config: parsed.data };
}
