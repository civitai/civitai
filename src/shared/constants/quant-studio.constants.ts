/** Client-safe: imported by the model page as well as the server. */

/** Flipt flag keys, shared with apps/quant-studio. */
export const QUANT_STUDIO_FLIPT_FLAG = 'quantStudio';
export const QUANT_STUDIO_SHARE_FLIPT_FLAG = 'quantStudioShare';

export const QUANT_STUDIO_URL = 'https://quant.civitai.com';
/** The civitai.com route that hosts the Studio's element. */
export const QUANT_STUDIO_SITE_PATH = '/quant-studio';

export function quantStudioNewHref(modelVersionId: number, format?: string) {
  const params = new URLSearchParams({ modelVersionId: String(modelVersionId) });
  if (format) params.set('format', format);
  return `${QUANT_STUDIO_SITE_PATH}/new?${params}`;
}

/** The `orchestrator:` prefix makes these buckets fail closed (rate-limit-bucket.ts). */
export const QUANTS_SUBMIT_BUCKET = 'orchestrator:quantize';
export const QUANTS_SHARE_BUCKET = 'orchestrator:quantShare';

/** Shared-quant row states. `expired`: the orchestrator no longer holds the file; `removed`: delisted. */
export const quantShareStatuses = ['available', 'expired', 'removed'] as const;
export type QuantShareStatus = (typeof quantShareStatuses)[number];

/** An expired share nobody re-creates within this many days is delisted. */
export const QUANT_SHARE_DELIST_DAYS = 30;
