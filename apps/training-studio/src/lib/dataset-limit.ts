import { nsfwLevelLabel } from './nsfw-rating';
import { forEachPooled } from './orchestrator-core';
import type { BlobHead } from './upload-readiness';

/** A training the orchestrator will limit: the highest rating its samples and the images made with its
 *  model may have, and the dataset files that cause it. `blobIds` is empty when none could be named. */
export interface DatasetLimit {
  nsfwLevel: string;
  blobIds: string[];
}

/** Stands for "not asked": never settles, so the server and the browser both render nothing for it. */
export const DATASET_LIMIT_NOT_ASKED: Promise<DatasetLimit | null> = new Promise(() => {});

/** POST /api/dataset-limit: null when the orchestrator would not limit this run, or could not say. */
export interface DatasetLimitResult {
  limit: DatasetLimit | null;
}

/** On a dataset blob's HEAD when what is made from it is capped (a real photo caps at PG-13). */
const OUTPUT_CEILING_HEADER = 'x-output-nsfw-ceiling';
const HEAD_TIMEOUT_MS = 15_000;
const HEAD_CONCURRENCY = 8;

/** The files whose own answer says they cap what is made from them. A file that can't be read is left out. */
export async function limitingBlobs(
  head: BlobHead,
  blobIds: string[],
  timeoutMs = HEAD_TIMEOUT_MS
): Promise<string[]> {
  const limiting: string[] = [];
  await forEachPooled([...new Set(blobIds)], HEAD_CONCURRENCY, async (blobId) => {
    try {
      const res = await head(blobId, AbortSignal.timeout(timeoutMs));
      if (res.headers.has(OUTPUT_CEILING_HEADER)) limiting.push(blobId);
    } catch {
      // unread: not named
    }
  });
  return limiting;
}

/** `removeCount` and `noun` let an edit dataset say how many pairs Remove takes out. */
export function datasetLimitMessage(
  limit: DatasetLimit | null | undefined,
  { removeCount, noun = 'image' }: { removeCount?: number; noun?: 'image' | 'pair' } = {}
): string | null {
  const label = nsfwLevelLabel(limit?.nsfwLevel);
  if (!limit || !label) return null;
  const outcome = `This training will be limited to ${label}: samples and images made with the model can't be rated higher.`;
  const n = removeCount ?? limit.blobIds.length;
  if (n === 0) return outcome;
  const what =
    n === 1 ? `1 ${noun} looks like a real photo` : `${n} ${noun}s look like real photos`;
  return `${outcome} ${what}; remove ${n === 1 ? 'it' : 'them'} to train without the limit.`;
}
