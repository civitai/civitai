import { extOfAir, isTrainableExt } from '$lib/media';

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

/** The dataset blobs the orchestrator would refuse for their file type. A reference without an
 *  extension isn't judged. */
export const untrainableBlobs = (airs: string[]): string[] =>
  airs.filter((air) => {
    const ext = extOfAir(air);
    return ext !== undefined && !isTrainableExt(ext);
  });

/** Why some dataset files can't train for their type, or undefined when every one can. */
export function untrainableTypesProblem(airs: string[]): string | undefined {
  const refused = untrainableBlobs(airs);
  if (refused.length === 0) return undefined;
  const exts = [...new Set(refused.map((air) => `.${extOfAir(air)}`))].join(', ');
  const n = refused.length;
  return `${n.toLocaleString()} ${
    n === 1 ? 'file is' : 'files are'
  } ${exts}, which training can't use. Remove ${n === 1 ? 'it' : 'them'} to start.`;
}
