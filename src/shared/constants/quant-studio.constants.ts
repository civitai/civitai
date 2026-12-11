/**
 * Quant Studio (`apps/quant-studio`): makes quantized copies of a model file on the orchestrator.
 * Client-safe: read by the model page and by the server.
 */

/** The access flag shared by the site and the Studio. Off for a user: no entry point, and `Quantize` answers no. */
export const QUANT_STUDIO_FLIPT_FLAG = 'quantStudio';
/** Whether the Studio offers Share; read by both apps. */
export const QUANT_STUDIO_SHARE_FLIPT_FLAG = 'quantStudioShare';

export const QUANT_STUDIO_URL = 'https://quant.civitai.com';
/** The civitai.com route that hosts the Studio's element. */
export const QUANT_STUDIO_SITE_PATH = '/quant-studio';

export function quantStudioNewHref(modelVersionId: number, format?: string) {
  const params = new URLSearchParams({ modelVersionId: String(modelVersionId) });
  if (format) params.set('format', format);
  return `${QUANT_STUDIO_SITE_PATH}/new?${params}`;
}

/** Usage-limit buckets: one counted quantize submit, one share. Under `orchestrator`, so they fail closed. */
export const QUANTS_SUBMIT_BUCKET = 'orchestrator:quantize';
export const QUANTS_SHARE_BUCKET = 'orchestrator:quantShare';

/** Shared-quant row states. `expired`: the orchestrator no longer holds the file; `removed`: delisted. */
export const quantShareStatuses = ['available', 'expired', 'removed'] as const;
export type QuantShareStatus = (typeof quantShareStatuses)[number];

/** An expired share nobody re-creates within this many days is delisted. */
export const QUANT_SHARE_DELIST_DAYS = 30;
