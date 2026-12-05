/**
 * Training-tag summary for one model file, read from its safetensors `__metadata__`.
 *
 * The spec is "Training tags" in docs/features/model-file-scanning.md, and the golden fixtures in
 * ./training-tags.fixtures/ define it. The orchestrator's model scanner ports this function and must
 * pass the same fixtures, so change a rule here only together with the spec and the fixtures.
 *
 * Mechanism only: it counts what the file says and makes no judgement about which tags matter.
 */

export type TrainingTagStatus = 'ok' | 'no-tag-keys' | 'placeholder' | 'parse-failed';

export type TrainingTagSummary = {
  status: TrainingTagStatus;
  imageCount: number | null;
  datasets: { name: string; imageCount: number | null; tagCount: number }[];
  tags: { tag: string; count: number }[];
  distinctTags: number;
  truncated: boolean;
};

export const TRAINING_TAG_LIMITS = {
  datasets: 64,
  distinctTags: 50_000,
  tagLength: 200,
  datasetNameLength: 120,
} as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

/** A value the file stores as a JSON string, sometimes encoded twice, or one already decoded. */
function decode(value: unknown): unknown {
  let v = value;
  for (let i = 0; i < 2 && typeof v === 'string'; i++) {
    try {
      v = JSON.parse(v);
    } catch {
      return undefined;
    }
  }
  return typeof v === 'string' ? undefined : v;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

// C0/C1 controls and the bidi overrides, isolates and marks, which can reorder text in the mod UI.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** Strips unsafe characters and cuts to `max` code points, so no surrogate pair is split. */
function clean(raw: string, max: number): { text: string; cut: boolean } {
  const chars = Array.from(raw.replace(UNSAFE_CHARS, '').replace(LONE_SURROGATE, '\ufffd'));
  return { text: chars.slice(0, max).join(''), cut: chars.length > max };
}

function datasetName(raw: string): string {
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return clean(base, TRAINING_TAG_LIMITS.datasetNameLength).text;
}

type DatasetEntries = Iterable<[dir: string, tags: unknown]>;

/** Tag-frequency maps as `[dir, { tag: count }]` pairs, read lazily so the bounds apply while reading. */
function tagFrequencyMaps(meta: Obj): DatasetEntries | 'missing' | 'invalid' {
  if ('ss_tag_frequency' in meta) {
    const decoded = decode(meta.ss_tag_frequency);
    return isObj(decoded) ? Object.entries(decoded) : 'invalid';
  }
  if ('ss_datasets' in meta) {
    const decoded = decode(meta.ss_datasets);
    return Array.isArray(decoded) ? datasetTagMaps(decoded) : 'invalid';
  }
  return 'missing';
}

function* datasetTagMaps(datasets: unknown[]): Generator<[string, unknown]> {
  for (const dataset of datasets) {
    if (isObj(dataset) && isObj(dataset.tag_frequency))
      yield* Object.entries(dataset.tag_frequency);
  }
}

/** `ss_dataset_dirs`: `{ "<dir>": { n_repeats, img_count } }`, keyed like the tag-frequency maps. */
function imageCounts(meta: Obj): Map<string, number> {
  const out = new Map<string, number>();
  const dirs = decode(meta.ss_dataset_dirs);
  if (!isObj(dirs)) return out;
  for (const [dir, info] of Object.entries(dirs)) {
    if (isObj(info) && isCount(info.img_count)) out.set(dir, info.img_count);
  }
  return out;
}

const empty = (status: TrainingTagStatus): TrainingTagSummary => ({
  status,
  imageCount: null,
  datasets: [],
  tags: [],
  distinctTags: 0,
  truncated: false,
});

export function summarizeTrainingTags(metadata: unknown): TrainingTagSummary {
  const meta = decode(metadata);
  if (!isObj(meta)) return empty('parse-failed');

  const maps = tagFrequencyMaps(meta);
  if (maps === 'missing') return empty('no-tag-keys');
  if (maps === 'invalid') return empty('parse-failed');

  const images = imageCounts(meta);
  let truncated = false;
  const totals = new Map<string, number>();
  const datasets: TrainingTagSummary['datasets'] = [];

  const dirs = new Set<string>();
  for (const [dir, tags] of maps) {
    // A dir listed in two datasets (one image set at two resolutions) holds the same captions: count it once.
    if (dirs.has(dir)) continue;
    if (dirs.size >= TRAINING_TAG_LIMITS.datasets) {
      truncated = true;
      break;
    }
    dirs.add(dir);
    const seen = new Set<string>();
    if (isObj(tags)) {
      for (const [rawTag, count] of Object.entries(tags)) {
        if (!isCount(count)) continue;
        const { text, cut } = clean(rawTag.trim().toLowerCase(), TRAINING_TAG_LIMITS.tagLength);
        const tag = text.trim();
        if (!tag) continue;
        if (cut) truncated = true;
        if (!totals.has(tag) && totals.size >= TRAINING_TAG_LIMITS.distinctTags) {
          truncated = true;
          continue;
        }
        const sum = (totals.get(tag) ?? 0) + count;
        if (sum > Number.MAX_SAFE_INTEGER) truncated = true;
        totals.set(tag, Math.min(sum, Number.MAX_SAFE_INTEGER));
        seen.add(tag);
      }
    }
    datasets.push({
      name: datasetName(dir),
      imageCount: images.get(dir) ?? null,
      tagCount: seen.size,
    });
  }

  if (totals.size === 0) return { ...empty('placeholder'), datasets, truncated };

  const tags = [...totals]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const known = datasets.map((d) => d.imageCount);
  let imageCount: number | null = null;
  if (known.length && known.every((n) => n !== null)) {
    const sum = (known as number[]).reduce((a, b) => a + b, 0);
    if (sum > Number.MAX_SAFE_INTEGER) truncated = true;
    imageCount = Math.min(sum, Number.MAX_SAFE_INTEGER);
  }

  return { status: 'ok', imageCount, datasets, tags, distinctTags: totals.size, truncated };
}
