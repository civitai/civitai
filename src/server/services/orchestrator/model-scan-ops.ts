/** Marks a model-file scan whose result writes only its verdicts (applyScanOnlyOutcome). */
export const SCAN_ONLY_RESCAN_OP = 'scan-only-rescan';
/** Marks a model-file scan whose result replaces verdicts and hashes together, sends no hash-fix
 *  notice, and is written only over the url it was submitted for, when the scanned SHA256 matches
 *  the expected one. */
export const MAINTENANCE_RESCAN_OP = 'maintenance-rescan';
