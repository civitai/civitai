import { backend, hostConfig, navigate } from '$lib/host';
import type { DatasetItem } from '$lib/data/trainingRows';
import { trainingBlobKey } from '$lib/train-core';

export interface ReuseItem {
  air: string;
  caption: string;
  name: string;
  /** The run the blobs belong to — DataStep fetches each preview through it lazily. Reuse used to
   *  download EVERY dataset image up front, which read as an indefinite "Loading…" on any large or
   *  slow dataset; the `air` is what trains, so the hand-off must never wait on previews. */
  workflowId: string;
  /** Set on an edit run's items: its pair layout path (`DatasetItem.path`). */
  path?: string;
  /** A starting image the run also rendered samples from: the URL it sent then, which a new run's
   *  samples and helpers can send again. */
  url?: string;
  /** How many times the run trained this blob, when more than once (per-image repeats). */
  repeats?: number;
}

/** Dev-preview stand-ins are plain fetchable URLs; anything blob-backed needs the authenticated
 *  fetch through the seam (`backend().datasetBlob`). A stand-in never shows a rating badge: the
 *  rating only exists as the orchestrator's `X-NSFW-Level` on a blob fetch. */
export function directDatasetUrl(air: string): string | null {
  const isAbsolute = air.startsWith('http://') || air.startsWith('https://');
  return isAbsolute && !air.includes('/v2/consumer/blobs/') && !air.includes('civitai')
    ? air
    : null;
}

async function fetchDirect(url: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(String(res.status));
  return res.blob();
}

/** One of the run's dataset blobs: a dev stand-in fetches directly, a blob-backed one through the
 *  seam, which only serves the named run's own blobs. */
export async function fetchRunBlob(air: string, workflowId: string): Promise<Blob> {
  const direct = directDatasetUrl(air);
  return direct ? fetchDirect(direct) : (await backend().datasetBlob(air, workflowId)).blob;
}

/** A sample the dev preview fetches directly; null outside it, whatever the URL's host. */
const sampleStandIn = (url: string) => (hostConfig().devPreview ? directDatasetUrl(url) : null);

/** One of the run's samples: a dev stand-in fetches directly, anything else through `sampleBlob`, never
 *  `datasetBlob`. */
export async function fetchSampleBlob(air: string, workflowId: string): Promise<Blob> {
  const direct = sampleStandIn(air);
  return direct ? fetchDirect(direct) : backend().sampleBlob(air, workflowId);
}

/** Whether `fetchSampleBlob` can read this sample: a consumer blob, an AIR, a bare key or a dev
 *  stand-in. A legacy run's plain signed storage URL is none of these, and fetching it directly would
 *  skip the run's mature placeholder. */
export function sampleReadableThroughRun(url: string): boolean {
  const isAbsolute = url.startsWith('http://') || url.startsWith('https://');
  return !isAbsolute || url.includes('/v2/consumer/blobs/') || sampleStandIn(url) !== null;
}

/** A blob-backed item's bytes as a local object URL for its preview ('' when they can't be read),
 *  with the blob's scan rating when the orchestrator sent one. */
export function blobPreview(
  air: string,
  workflowId: string
): Promise<{ url: string; nsfwLevel?: string }> {
  return backend()
    .datasetBlob(air, workflowId)
    .then(({ blob, nsfwLevel }) => ({ url: URL.createObjectURL(blob), nsfwLevel }))
    .catch(() => ({ url: '' }));
}

export function toReuseItems(
  dataset: DatasetItem[],
  workflowId: string,
  sampleImages: string[] = []
): ReuseItem[] {
  const sampleUrls = new Map(sampleImages.map((url) => [trainingBlobKey(url), url]));
  if (!isPairDataset(dataset)) return foldRepeats(dataset, workflowId);
  return dataset.map((item, i) => {
    const url = item.path ? sampleUrls.get(trainingBlobKey(item.air)) : undefined;
    return {
      air: item.air,
      caption: item.caption,
      name: item.path ?? `image ${i + 1}`,
      workflowId,
      ...(item.path ? { path: item.path } : {}),
      ...(url ? { url } : {}),
    };
  });
}

/** A repeated image went out as one copy per repeat (`expandRepeats`); fold them back into one item. */
function foldRepeats(dataset: DatasetItem[], workflowId: string): ReuseItem[] {
  const byKey = new Map<string, ReuseItem>();
  dataset.forEach((item, i) => {
    const key = trainingBlobKey(item.air);
    const have = byKey.get(key);
    if (have) have.repeats = (have.repeats ?? 1) + 1;
    else
      byKey.set(key, { air: item.air, caption: item.caption, name: `image ${i + 1}`, workflowId });
  });
  return [...byKey.values()];
}

/** An edit run's dataset: pairs placed by path, which only the edit Data step can take. A repeat
 *  copy's path (`repeat_…`) is not a pair. */
export const isPairDataset = (dataset: { path?: string }[]) =>
  dataset.some((i) => /^(control_1|main)\//.test(i.path ?? ''));

/** Store the dataset for the new-flow hand-off and navigate there (the Select→Data flow pre-fills it). */
export function handoffReuse(items: ReuseItem[]) {
  sessionStorage.setItem('ts:reuse-dataset', JSON.stringify(items));
  void navigate({ view: 'new' });
}

/** Remix: fetch a run's dataset and start a new training pre-loaded with it (reuse the blob airs — no
 *  re-upload). Throws a user-facing message when the run has no reusable dataset so callers can show it. */
export async function remixFromRun(workflowId: string): Promise<void> {
  const { dataset, sourceImages } = await backend().getRunDetail(workflowId);
  if (dataset.length === 0) throw new Error("This run's data can't be reused.");
  handoffReuse(toReuseItems(dataset, workflowId, sourceImages));
}
