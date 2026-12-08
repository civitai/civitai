/** Caps on what one captions read returns. */
export const CAPTION_LIMITS = {
  files: 5_000,
  /** UTF-8 bytes kept of one caption; the rest is cut. */
  captionBytes: 2 * 1024,
  /** UTF-8 bytes of caption text in one response; captions past it are left out. */
  totalBytes: 2 * 1024 * 1024,
} as const;

/** One caption file. `text` is null when the entry is not readable text. */
export type TrainingCaption = { file: string; text: string | null; cut: boolean };

/**
 * A version's training captions. `unavailable` covers every case where none can be shown: no dataset,
 * a dataset that cannot be range-read, or a version whose captions are not shown.
 */
export type TrainingCaptions =
  | { status: 'ok'; captions: TrainingCaption[]; captionFiles: number; truncated: boolean }
  | { status: 'purged' }
  /** A Training Studio run: its captions are not read here. */
  | { status: 'studio' }
  | { status: 'unavailable' };

export const CAPTIONS_CAVEAT =
  'From the captions in the on-site training dataset. Captions come from the uploader or the auto-captioner and are not verified.';

/** The directory key the caption tag counts are filed under. */
export const CAPTIONS_DATASET = 'captions';

/**
 * Captions as Kohya-style metadata, so the shared tag summarizer counts them: each caption split on
 * commas, every non-empty piece counted once per occurrence, as `ss_tag_frequency` records it.
 */
export function captionTagMetadata(captions: TrainingCaption[]) {
  const freq: Record<string, number> = Object.create(null);
  let images = 0;
  for (const c of captions) {
    if (c.text === null) continue;
    images++;
    for (const piece of c.text.split(',')) {
      const tag = piece.trim();
      if (tag) freq[tag] = (freq[tag] ?? 0) + 1;
    }
  }
  return {
    ss_tag_frequency: { [CAPTIONS_DATASET]: freq },
    ss_dataset_dirs: { [CAPTIONS_DATASET]: { n_repeats: 1, img_count: images } },
  };
}
