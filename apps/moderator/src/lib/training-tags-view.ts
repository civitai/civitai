import {
  cleanText,
  summarizeTrainingTags,
  type TrainingTagStatus,
  type TrainingTagSummary,
} from './training-tags';

/** What the Model Lookup "Training tags" panel shows for one file. */
export type TrainingTagsView = Omit<TrainingTagSummary, 'status'> & {
  /** `no-header`: nothing stored. `too-large`: stored, but over `TRAINING_TAGS_VIEW.maxStoredBytes`. */
  status: TrainingTagStatus | 'no-header' | 'too-large';
  /** Tags matching `q` when one was given, else the top tags. */
  matches: number | null;
  otherKeys: { key: string; value: string }[];
  otherKeysTruncated: boolean;
};

/** What `/api/training-tags` answers: the view, and whether it was read from the file's metadata or,
 *  when that has no tags, from the version's dataset captions. */
export type TrainingTagsResponse = TrainingTagsView & { source: 'metadata' | 'captions' };

export const TRAINING_TAGS_VIEW = {
  /** The file types that carry a trained model's metadata; the endpoint serves no other. */
  fileTypes: ['Model', 'Pruned Model'],
  maxStoredBytes: 1_048_576,
  topTags: 100,
  matchedTags: 500,
  minQuery: 2,
  otherKeys: 200,
  otherKeyLength: 120,
  otherValueLength: 300,
} as const;

// Read by the tag summary, or able to carry local paths.
const SKIPPED_KEYS = new Set(['ss_tag_frequency', 'ss_datasets', 'ss_dataset_dirs']);
// Values that are often a local path; only the last segment is shown.
const PATH_KEYS = new Set(['ss_sd_model_name', 'ss_vae_name', 'ss_output_name']);

// Display only, unlike the spec-pinned `datasetName` in training-tags.ts; `cleanText` bounds it after.
const lastSegment = (v: string) => v.split(/[\\/]/).filter(Boolean).pop() ?? '';

function otherKeys(header: Record<string, unknown>) {
  const L = TRAINING_TAGS_VIEW;
  const keys = Object.keys(header)
    .filter((k) => !SKIPPED_KEYS.has(k))
    .sort();
  const rows = keys.slice(0, L.otherKeys).map((key) => {
    const raw = header[key];
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw) ?? '';
    return {
      key: cleanText(key, L.otherKeyLength).text,
      value: cleanText(PATH_KEYS.has(key) ? lastSegment(text) : text, L.otherValueLength).text,
    };
  });
  return { rows, truncated: keys.length > L.otherKeys };
}

const empty = (status: TrainingTagsView['status']): TrainingTagsView => ({
  status,
  imageCount: null,
  datasets: [],
  tags: [],
  distinctTags: 0,
  truncated: false,
  matches: null,
  otherKeys: [],
  otherKeysTruncated: false,
});

/**
 * `header` is `ModelFile.headerData`, or null when nothing is stored or it is over the size bound
 * (`storedBytes` tells the two apart). The full tag list never leaves the server: the top tags, or up
 * to `matchedTags` tags containing `q`.
 */
export function trainingTagsView(
  header: unknown,
  storedBytes: number | null,
  q = ''
): TrainingTagsView {
  if (storedBytes == null) return empty('no-header');
  if (storedBytes > TRAINING_TAGS_VIEW.maxStoredBytes) return empty('too-large');
  // A stored JSON null comes back as null too.
  if (header == null) return empty('no-header');

  const summary = summarizeTrainingTags(header);
  const other =
    header && typeof header === 'object' && !Array.isArray(header)
      ? otherKeys(header as Record<string, unknown>)
      : { rows: [], truncated: false };

  const needle = q.trim().toLowerCase();
  let tags = summary.tags.slice(0, TRAINING_TAGS_VIEW.topTags);
  let matches: number | null = null;
  if (needle.length >= TRAINING_TAGS_VIEW.minQuery) {
    const found = summary.tags.filter((t) => t.tag.includes(needle));
    matches = found.length;
    tags = found.slice(0, TRAINING_TAGS_VIEW.matchedTags);
  }

  return {
    ...summary,
    tags,
    matches,
    otherKeys: other.rows,
    otherKeysTruncated: other.truncated,
  };
}
