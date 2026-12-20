export const DMCA_NOTICE = 'dmca-notice';
export const INTIMATE_IMAGE_REMOVAL = 'intimate-image-removal';
const DMCA_COUNTER_NOTICE = 'dmca-counter-notice';
/** Imported DMCA cases carry this key; filed ones carry the form's key. */
const DMCA_IMPORTED = 'dmca';

/** Copyright claims that take a per-target copy verdict: a counter-notice is not one. */
const COPY_CLAIM_PROCESSES: ReadonlySet<string> = new Set([DMCA_IMPORTED, DMCA_NOTICE]);
export const isCopyClaimProcess = (key: string) => COPY_CLAIM_PROCESSES.has(key);

/** The DMCA forms, whose notices come from the DMCA sender. */
const DMCA_FORM_PROCESSES: ReadonlySet<string> = new Set([DMCA_NOTICE, DMCA_COUNTER_NOTICE]);
export const isDmcaFormProcess = (key: string) => DMCA_FORM_PROCESSES.has(key);
