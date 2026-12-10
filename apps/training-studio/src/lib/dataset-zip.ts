import JSZip from 'jszip';
import { extOfMime } from '$lib/media';
import { pool } from '$lib/pool';
import { withTrigger } from '$lib/training-trigger';

/** One dataset file for the zip: `base` names both the media file and its `.txt` caption. `ext` is the
 *  caller's best guess; the blob's MIME is the fallback when it has none. */
export interface DatasetZipItem {
  base: string;
  ext?: string;
  caption: string;
  load: () => Promise<Blob>;
}

/** Filesystem-safe, case-insensitively unique base names (`a`, `a-2`, …) in input order — two files
 *  sharing a base would also share one caption `.txt` in the zip. */
export function uniqueBaseNames(names: string[], fallback = 'image'): string[] {
  const used = new Set<string>();
  return names.map((name) => {
    const clean =
      name
        .replace(/[\\/:*?"<>|\p{Cc}]+/gu, '_')
        .replace(/^[.\s]+|[.\s]+$/g, '')
        .slice(0, 120) || fallback;
    let base = clean;
    for (let n = 2; used.has(base.toLowerCase()); n++) base = `${clean}-${n}`;
    used.add(base.toLowerCase());
    return base;
  });
}

/** A standard LoRA-layout zip: each media file plus a same-named `.txt` caption, which round-trips with
 *  the Data step's "Import .zip" and works in other trainers. Items whose bytes can't be loaded are
 *  skipped and counted; `blob` is null when none loaded, so an empty zip never reads as success.
 *  `trigger` leads every caption that lacks it, as training applies it: other trainers only learn a
 *  trigger word from the captions, and the Data step's import recognises a shared first tag. An
 *  uncaptioned file stays uncaptioned, so re-importing still auto-labels it. */
export async function buildDatasetZip(
  items: DatasetZipItem[],
  trigger = '',
  /** Written as-is beside the items (path → content); the zip is built even when no item loads. */
  files: Record<string, string> = {}
): Promise<{ blob: Blob | null; included: number; failed: number }> {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) zip.file(path, content);
  let included = 0;
  await pool(items, 6, async (item) => {
    let blob: Blob;
    try {
      blob = await item.load();
    } catch {
      return;
    }
    included += 1;
    // Bytes, not the Blob: JSZip only reads Blobs where it detects browser support (not under the tests).
    zip.file(`${item.base}.${item.ext ?? extOfMime(blob.type) ?? 'png'}`, await blob.arrayBuffer());
    const caption = item.caption.trim();
    if (caption) zip.file(`${item.base}.txt`, withTrigger(trigger, caption));
  });
  const failed = items.length - included;
  if (included === 0 && !Object.keys(files).length) return { blob: null, included, failed };
  const bytes = await zip.generateAsync({ type: 'arraybuffer' });
  return { blob: new Blob([bytes], { type: 'application/zip' }), included, failed };
}

export function saveBlob(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}

/** The trigger word a finished run's dataset download should carry: AI Toolkit keeps it out of the captions
 *  as `triggerWord`; Kohya runs have none there because their captions already include it. */
export function runZipTrigger(training: Record<string, unknown>): string {
  return typeof training.triggerWord === 'string' ? training.triggerWord : '';
}
