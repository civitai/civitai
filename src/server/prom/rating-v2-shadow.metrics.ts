import { registerCounterWithLabels } from '@civitai/telemetry/client';

/** Rating-v2 shadow scan callbacks by outcome; `no_rating` is a succeeded scan with no usable axes. */
export const ratingV2ShadowWebhookCounter = registerCounterWithLabels({
  name: 'rating_v2_shadow_webhook_total',
  help: 'Rating-v2 shadow scan callbacks by outcome',
  labelNames: ['result'] as const,
});
