/** What a `ModelPreview` file row offers. A purged file has no bytes, so it shows a label in place of
 *  its visibility badge and offers no View or download. */
export type PreviewFileControl =
  | { kind: 'purged'; label: string }
  | { kind: 'view' }
  | { kind: 'download' };

export function previewFileControl(file: { type: string; purged: boolean }): PreviewFileControl {
  const training = file.type === 'Training Data';
  if (file.purged)
    return {
      kind: 'purged',
      label: training ? 'Training data removed (purged)' : 'File removed (purged)',
    };
  return training ? { kind: 'view' } : { kind: 'download' };
}

/** Whether a Pending pickle result means "not scanned yet". The SQL is the same rule for `getVersions`'
 *  count, over `ModelFile as mf`: change both. */
const pendingPickleCounts = (file: { type: string }) => file.type !== 'Training Data';
export const PENDING_PICKLE_COUNTS_SQL = `mf."type" <> 'Training Data'`;

export type FileScanFlag = { kind: 'danger' | 'failed' | 'pending'; label: string; class: string };

/** The badge a file's scan results earn, or null for a clean file. Clean files say nothing: a column of
 *  "Success" badges would bury the one that is not. A purged file keeps only a Danger result; "not
 *  scanned yet" on bytes that are gone would read as pending. */
export function fileScanFlag(file: {
  type: string;
  pickleScan: string;
  virusScan: string;
  purged: boolean;
}): FileScanFlag | null {
  if (file.pickleScan === 'Danger' || file.virusScan === 'Danger')
    return {
      kind: 'danger',
      label: file.virusScan === 'Danger' ? 'Virus detected' : 'Unsafe pickle',
      class: 'border-red-500/40 bg-red-500/15 text-red-300',
    };
  if (file.purged) return null;
  const amber = 'border-amber-500/40 bg-amber-500/10 text-amber-300';
  if (file.pickleScan === 'Error' || file.virusScan === 'Error')
    return { kind: 'failed', label: 'Scan failed', class: amber };
  if (file.virusScan !== 'Success' || (file.pickleScan !== 'Success' && pendingPickleCounts(file)))
    return { kind: 'pending', label: 'Not scanned yet', class: amber };
  return null;
}
