import { registerCounterWithLabels } from '@civitai/telemetry/client';

/**
 * V3 shadow producer outcomes. `stage` is submit, callback or write; `result` is what happened there
 * (admitted, recorded, or the refusal: brake, store_not_ready, cap_unset, sampled_out, row_cap, spend_cap,
 * budget_unavailable, not_allowed, duplicate, rejected, error).
 */
export const v3ShadowCounter = registerCounterWithLabels({
  name: 'v3_shadow_total',
  help: 'V3 shadow producer outcomes by producer, stage and result',
  labelNames: ['producer', 'stage', 'result'] as const,
});
