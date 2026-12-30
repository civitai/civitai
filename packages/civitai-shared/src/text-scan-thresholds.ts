import { z } from 'zod';
import { normalizeLabel } from './moderation-label';

/** `KeyValue` row the moderator app writes and the main app's text-moderation webhook reads. */
export const THRESHOLD_OVERRIDES_KEY = 'text-moderation:threshold-overrides';

// An allow-list, so a label the scanner adds later keeps its own threshold until it is listed here.
const RAISABLE_LABELS: ReadonlySet<string> = new Set([
  'bestiality',
  'celebrity',
  'explicit',
  'extremism',
  'impersonating civitai staff',
  'menstruation',
  'nsfw',
  'scat',
  'suggestive',
  'urine',
]);

/** Whether moderators may raise the label's threshold. Every label not listed stays fixed. */
export const canRaiseThreshold = (label: string) => RAISABLE_LABELS.has(normalizeLabel(label));

export const thresholdSchema = z.number().min(0).max(1);

// Add an entity type only if its adapter decides from `blocked` and `triggeredLabels`: one that reads
// `results` still acts on a dropped label.
const thresholdOverridesSchema = z.strictObject({
  TrackLyrics: z.record(z.string(), thresholdSchema).optional(),
});
export type ThresholdOverrides = z.infer<typeof thresholdOverridesSchema>;

/** Null when any part is malformed, so a bad entry never applies the rest. */
export function parseThresholdOverrides(value: unknown): ThresholdOverrides | null {
  return thresholdOverridesSchema.safeParse(value).data ?? null;
}
