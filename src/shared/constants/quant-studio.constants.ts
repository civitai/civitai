/** Client-safe: imported by the model page as well as the server. */
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';

/** Flipt flag keys for Quant Studio. */
export const QUANT_STUDIO_FLIPT_FLAG = 'quantStudio';
export const QUANT_STUDIO_SHARE_FLIPT_FLAG = 'quantStudioShare';
export const QUANT_STUDIO_EXCLUSIONS_FLIPT_FLAG = 'quantStudioExclusions';

export const QUANT_STUDIO_URL = 'https://quant.civitai.com';

/** What a quant is paid with, on every domain: `CURRENCIES` in Quant Studio's `orchestrator.ts`. */
export const QUANT_BUZZ_TYPES: BuzzSpendType[] = ['yellow', 'blue'];

/** Base models no new quant can be made of while `quantStudioExclusions` is on. */
export const QUANT_EXCLUDED_BASE_MODELS: readonly string[] = ['Flux.1 D'];

/** A quant format as people read it: `int8_convrot` → `INT8`, `nvfp4` → `NVFP4`. */
export const quantFormatLabel = (format: string) =>
  (format === 'int8_convrot' ? 'int8' : format).toUpperCase();

/** The `orchestrator:` prefix makes these buckets fail closed (rate-limit-bucket.ts). */
export const QUANTS_SUBMIT_BUCKET = 'orchestrator:quantize';
export const QUANTS_SHARE_BUCKET = 'orchestrator:quantShare';

/** Shared-quant row states. `expired`: the orchestrator no longer holds the file; `removed`: delisted. */
export type QuantShareStatus = 'available' | 'expired' | 'removed';

/** An expired share nobody re-creates within this many days is delisted. */
export const QUANT_SHARE_DELIST_DAYS = 30;
