import { getContext, setContext } from 'svelte';
import { backend } from '$lib/host';
import { directDatasetUrl } from '$lib/reuse';
import { buildDatasetZip, saveBlob } from '$lib/dataset-zip';
import { runFileStem, sampleZipEntries, type TrainingDetail } from '$lib/data/trainingRows';
import { resignDelayMs } from '$lib/stable-src';

/** One of the run's media blobs (a dataset item or a sample): a dev stand-in fetches directly, a
 *  blob-backed one through the seam, which only serves the named run's own blobs. */
export async function fetchRunBlob(air: string, workflowId: string): Promise<Blob> {
  const direct = directDatasetUrl(air);
  if (!direct) return (await backend().datasetBlob(air, workflowId)).blob;
  const res = await fetch(direct);
  if (!res.ok) throw new Error(String(res.status));
  return res.blob();
}

/** "Samples (.zip)": every epoch's samples with their prompts, zipped in the browser like the dataset.
 *  The orchestrator's archive URL carries its whole manifest and splits a run's samples into parts. */
export function samplesZip(detail: () => TrainingDetail) {
  let zipping = $state(false);
  let error = $state('');
  return {
    get zipping() {
      return zipping;
    },
    get error() {
      return error;
    },
    async run() {
      const d = detail();
      const entries = sampleZipEntries(d);
      if (zipping || !entries.length) return;
      zipping = true;
      error = '';
      try {
        const { blob, failed } = await buildDatasetZip(
          entries.map((e) => ({ ...e, load: () => fetchRunBlob(e.url, d.workflowId) }))
        );
        if (!blob) {
          error = "Couldn't fetch the samples — nothing to download.";
          return;
        }
        saveBlob(blob, `${runFileStem(d.name, d.base)}-samples.zip`);
        if (failed > 0)
          error = `${failed} sample${
            failed === 1 ? '' : 's'
          } couldn't be fetched — left out of the zip.`;
      } finally {
        zipping = false;
      }
    },
  };
}

const REFRESH_KEY = Symbol('sample-refresh');
/** A re-read within this long of the last one reuses it: a grid of failed tiles costs one read. */
const REFRESH_COOLDOWN_MS = 10_000;

/** Gives the run page's sample tiles a way to ask for fresh signatures, and re-reads the run a minute
 *  before the earliest signature on the page expires. Without it a finished run, which no longer polls,
 *  keeps the URLs of its first read until they expire and every later-loaded tile breaks. */
export function provideSampleRefresh(
  onRefresh: () => void | Promise<void>,
  signedUrls: () => (string | null | undefined)[]
): void {
  let last: { at: number; done: Promise<void> } | null = null;
  const refresh = (): Promise<void> => {
    if (last && Date.now() - last.at < REFRESH_COOLDOWN_MS) return last.done;
    const done = Promise.resolve()
      .then(onRefresh)
      .catch(() => undefined);
    last = { at: Date.now(), done };
    return done;
  };
  setContext(REFRESH_KEY, refresh);

  $effect(() => {
    const delay = resignDelayMs(signedUrls());
    if (delay === null) return;
    // setTimeout fires at once past 2^31-1 ms; a signature weeks out is re-read at that bound instead.
    const timer = setTimeout(refresh, Math.min(delay, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });
}

export function useSampleRefresh(): (() => Promise<void>) | undefined {
  return getContext<(() => Promise<void>) | undefined>(REFRESH_KEY);
}
