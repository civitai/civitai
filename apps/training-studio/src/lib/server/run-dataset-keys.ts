import { workflowToDetail } from '$lib/data/trainingRows';
import { editSourceAirs } from '$lib/edit-helpers-core';
import { blobIdFromAir, readWorkflow } from '$lib/orchestrator-core';
import { orchestratorClient } from './orchestrator';
import { RunWithheldError, withheldRuns, type Asker } from './withheld';

const TTL_MS = 60_000;
const MAX_ENTRIES = 500;
// A dataset grid asks for every image at once; one read of the run answers them all.
const cache = new Map<string, { at: number; keys: Promise<Set<string>> }>();

async function readKeys(token: string, asker: Asker, workflowId: string): Promise<Set<string>> {
  if ((await withheldRuns(asker, [workflowId])).has(workflowId)) throw new RunWithheldError();
  const { data, error } = await readWorkflow(orchestratorClient(token), workflowId);
  if (!data) {
    if (error?.status === 404) return new Set();
    throw new Error(`dataset keys: workflow read failed (${error?.detail ?? 'no data returned'})`);
  }
  const detail = workflowToDetail(data);
  const airs = [
    ...(detail?.dataset ?? []).map((i) => i.air),
    ...(detail?.epochs ?? []).flatMap((e) => e.samples.filter((s): s is string => !!s)),
    ...editSourceAirs(data),
  ];
  return new Set(airs.map(blobIdFromAir));
}

/** The blob keys `workflowId` may serve as media: a training run's dataset and its epochs' samples,
 *  or an image edit's starting images. Read with the caller's token, so another user's run gives none.
 *  Rejects with RunWithheldError for a withheld run. `maxAgeMs` re-reads a cached answer older than
 *  that: a training run gains sample keys as epochs land. */
export function runDatasetKeys(
  token: string,
  asker: Asker,
  workflowId: string,
  { maxAgeMs = TTL_MS } = {}
): Promise<Set<string>> {
  const key = `${asker.userId}\n${workflowId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < Math.min(maxAgeMs, TTL_MS)) return hit.keys;
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value!);
  const entry = { at: Date.now(), keys: readKeys(token, asker, workflowId) };
  cache.set(key, entry);
  // A failed read, or an empty answer from a run mid-transition, is not kept.
  const evict = () => cache.get(key) === entry && cache.delete(key);
  entry.keys.then((keys) => keys.size === 0 && evict(), evict);
  return entry.keys;
}
