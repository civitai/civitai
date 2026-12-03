/** Runs one Start may submit together. */
export const MAX_RUNS = 5;

/** A training submit refused for its size, by the Studio server or a proxy in front of it. */
export const DATASET_TOO_LARGE_MESSAGE =
  'This dataset is too large to start in one request. Remove some items and try again.';

/** The orchestrator refuses a `trainingData.items` list longer than this. Every repeat copy is an
 *  item, and an edit pair is two (its before and after images). */
export const MAX_TRAINING_ITEMS = 1000;

/** Why a dataset is too big to start, or undefined when it fits. `count` is what the Review step
 *  counts: before/after pairs when `pairs`, otherwise files with every repeat copy. */
export function datasetSizeProblem(
  count: number,
  { pairs = false, repeats = false }: { pairs?: boolean; repeats?: boolean } = {}
): string | undefined {
  const max = pairs ? MAX_TRAINING_ITEMS / 2 : MAX_TRAINING_ITEMS;
  if (count <= max) return undefined;
  const over = (count - max).toLocaleString();
  if (pairs)
    return `An edit dataset can hold at most ${max.toLocaleString()} pairs. Remove ${over} to start.`;
  if (repeats)
    return `A dataset can hold at most ${max.toLocaleString()} files, counting each repeat. Remove ${over} or lower some repeats to start.`;
  return `A dataset can hold at most ${max.toLocaleString()} files. Remove ${over} to start.`;
}
