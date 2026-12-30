import { z } from 'zod';

/** `KeyValue` row the moderator app writes and the main app's text-moderation webhook reads. */
export const THRESHOLD_OVERRIDES_KEY = 'text-moderation:threshold-overrides';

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
