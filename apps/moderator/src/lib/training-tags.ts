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

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function datasetName(raw: string): string {
  const base = raw.split(/[\\/]/).filter(Boolean).pop() ?? '';
  return base.slice(0, TRAINING_TAG_LIMITS.datasetNameLength);
}

/** Tag-frequency maps keyed by dataset directory: `{ "<dir>": { tag: count } }`. */
function tagFrequencyMaps(meta: Obj): Obj | 'missing' | 'invalid' {
  if ('ss_tag_frequency' in meta) {
    const decoded = decode(meta.ss_tag_frequency);
    return isObj(decoded) ? decoded : 'invalid';
  }
  if ('ss_datasets' in meta) {
    const decoded = decode(meta.ss_datasets);
    if (!Array.isArray(decoded)) return 'invalid';
    const merged: Obj = {};
    for (const dataset of decoded) {
      if (!isObj(dataset) || !isObj(dataset.tag_frequency)) continue;
      for (const [dir, tags] of Object.entries(dataset.tag_frequency)) {
        merged[dir] = mergeTagMaps(merged[dir], tags);
      }
    }
    return merged;
  }
  return 'missing';
}

function mergeTagMaps(a: unknown, b: unknown): Obj {
  const out: Obj = isObj(a) ? { ...a } : {};
  if (!isObj(b)) return out;
  for (const [tag, count] of Object.entries(b)) {
    const prev = out[tag];
    out[tag] = isCount(prev) && isCount(count) ? prev + count : count;
  }
  return out;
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

  const entries = Object.entries(maps);
  if (entries.length > TRAINING_TAG_LIMITS.datasets) truncated = true;

  for (const [dir, tags] of entries.slice(0, TRAINING_TAG_LIMITS.datasets)) {
    const seen = new Set<string>();
    if (isObj(tags)) {
      for (const [rawTag, count] of Object.entries(tags)) {
        if (!isCount(count)) continue;
        let tag = rawTag.trim().toLowerCase();
        if (!tag) continue;
        if (tag.length > TRAINING_TAG_LIMITS.tagLength) {
          tag = tag.slice(0, TRAINING_TAG_LIMITS.tagLength);
          truncated = true;
        }
        if (!totals.has(tag) && totals.size >= TRAINING_TAG_LIMITS.distinctTags) {
          truncated = true;
          continue;
        }
        totals.set(tag, (totals.get(tag) ?? 0) + count);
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
  const imageCount =
    known.length && known.every((n) => n !== null)
      ? (known as number[]).reduce((a, b) => a + b, 0)
      : null;

  return { status: 'ok', imageCount, datasets, tags, distinctTags: totals.size, truncated };
}
