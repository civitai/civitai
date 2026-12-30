import type { XGuardModerationOutput } from '@civitai/orchestration-client';
import * as z from 'zod';
import { normalizeLabel, triggeredLabelDetails } from '~/server/services/moderation-label-helpers';

// Add an entity type only if its adapter decides from `blocked` and `triggeredLabels`: one that reads
// `results` still acts on a dropped label.
const thresholdOverridesSchema = z.strictObject({
  TrackLyrics: z.record(z.string(), z.number().min(0).max(1)).optional(),
});
export type ThresholdOverrides = z.infer<typeof thresholdOverridesSchema>;

/** What the scanner decided, and the overrides that dropped a label from it. */
export type ScannerVerdict = {
  blocked: boolean;
  triggeredLabels: string[];
  overrides: Record<string, number>;
};

/** Null when any part is malformed, so a bad entry never applies the rest. */
export function parseThresholdOverrides(raw: string): ThresholdOverrides | null {
  try {
    return thresholdOverridesSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Drops each triggered label scoring under its entity type's override, and unblocks once none is
 * left. An override can only raise a threshold: it never adds a label.
 */
export function applyThresholdOverrides({
  entityType,
  output,
  overrides,
}: {
  entityType: string;
  output: XGuardModerationOutput;
  overrides: ThresholdOverrides;
}): { output: XGuardModerationOutput; scannerVerdict?: ScannerVerdict } {
  const thresholds = new Map(
    Object.entries(overrides[entityType as keyof ThresholdOverrides] ?? {}).map(([label, min]) => [
      normalizeLabel(label),
      min,
    ])
  );
  const dropped: Record<string, number> = {};
  for (const label of output.triggeredLabels) {
    const key = normalizeLabel(label);
    const threshold = thresholds.get(key);
    const score = triggeredLabelDetails(output, new Set([key]))[0]?.score;
    if (threshold !== undefined && score !== undefined && score < threshold)
      dropped[label] = threshold;
  }
  if (!Object.keys(dropped).length) return { output };

  const { blocked, triggeredLabels } = output;
  const remaining = triggeredLabels.filter((label) => !(label in dropped));
  return {
    output: { ...output, blocked: blocked && remaining.length > 0, triggeredLabels: remaining },
    scannerVerdict: { blocked, triggeredLabels, overrides: dropped },
  };
}
