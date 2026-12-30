import type { XGuardModerationOutput } from '@civitai/orchestration-client';
import {
  canRaiseThreshold,
  parseThresholdOverrides,
  THRESHOLD_OVERRIDES_KEY,
  type ThresholdOverrides,
} from '@civitai/shared/text-scan-thresholds';
import { dbKV } from '~/server/db/db-helpers';
import { logToAxiom } from '~/server/logging/client';
import {
  labelResultErrored,
  normalizeLabel,
  triggeredLabelDetails,
  triggeredLabelKeys,
} from '~/server/services/moderation-label-helpers';

/** What the scanner decided, and the overrides that dropped a label from it. */
export type ScannerVerdict = {
  blocked: boolean;
  triggeredLabels: string[];
  overrides: Record<string, number>;
};

/** What moderators saved. Missing, malformed or unreadable: none, so the scanner's verdict stands. */
export async function readThresholdOverrides(): Promise<ThresholdOverrides> {
  try {
    const overrides = parseThresholdOverrides(await dbKV.get(THRESHOLD_OVERRIDES_KEY, {}));
    if (!overrides) throw new Error('The stored value is malformed');
    return overrides;
  } catch (e) {
    logToAxiom({
      name: 'text-moderation-threshold-overrides',
      type: 'error',
      message: (e as Error).message,
    });
    return {};
  }
}

/**
 * Drops each triggered label scoring under its entity type's override, and unblocks once none is
 * left. An override can only raise a threshold: it never adds a label. One stored for a label that may
 * not be raised is ignored.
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
    Object.entries(overrides[entityType as keyof ThresholdOverrides] ?? {})
      .filter(([label]) => canRaiseThreshold(label))
      .map(([label, min]) => [normalizeLabel(label), min])
  );
  // Leave out failed labels: they score 0, so any override would drop them.
  const answered = { results: output.results.filter((r) => !labelResultErrored(r)) };
  const dropped: Record<string, number> = {};
  for (const label of output.triggeredLabels) {
    const key = normalizeLabel(label);
    const threshold = thresholds.get(key);
    const score = triggeredLabelDetails(answered, new Set([key]))[0]?.score;
    if (threshold !== undefined && score !== undefined && score < threshold)
      dropped[label] = threshold;
  }
  if (!Object.keys(dropped).length) return { output };

  const { blocked, triggeredLabels } = output;
  const remaining = triggeredLabels.filter((label) => !(label in dropped));
  // Read from both of the scanner's views: a label can be triggered in `results` alone.
  const droppedKeys = new Set(Object.keys(dropped).map(normalizeLabel));
  const stillTriggered = [...triggeredLabelKeys(output)].some((key) => !droppedKeys.has(key));
  return {
    output: { ...output, blocked: blocked && stillTriggered, triggeredLabels: remaining },
    scannerVerdict: { blocked, triggeredLabels, overrides: dropped },
  };
}
