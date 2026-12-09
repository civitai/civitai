import { getContext, setContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { backend } from '$lib/host';
import { fetchRunBlob } from '$lib/reuse';
import { buildDatasetZip, saveBlob } from '$lib/dataset-zip';
import { runFileStem, sampleZipEntries, type TrainingDetail } from '$lib/data/trainingRows';
import { resignDelayMs, signedPath } from '$lib/stable-src';

/** "Samples (.zip)": every epoch's samples with their prompts, zipped in the browser like the dataset.
 *  The orchestrator's archive URL carries its whole manifest and splits a run's samples into parts.
 *  State belongs to the run it was started for, so another run's page never shows it. */
export function samplesZip(detail: () => TrainingDetail) {
  let zippingRun = $state<string | null>(null);
  let failure = $state<{ run: string; message: string } | null>(null);
  const current = () => detail().workflowId;
  return {
    get available() {
      return detail().epochs.some((e) => e.samples.some((s) => s !== null));
    },
    get zipping() {
      return zippingRun === current();
    },
    get error() {
      return failure?.run === current() ? failure.message : '';
    },
    async run() {
      const d = detail();
      const entries = sampleZipEntries(d);
      if (zippingRun || !entries.length) return;
      const run = d.workflowId;
      zippingRun = run;
      failure = null;
      const fail = (message: string) => (failure = { run, message });
      try {
        const { blob, failed } = await buildDatasetZip(
          entries.map((e) => ({ ...e, load: () => fetchRunBlob(e.url, run, 'sample') }))
        );
        if (!blob) return fail("Couldn't fetch the samples — nothing to download.");
        saveBlob(blob, `${runFileStem(d.name, d.base)}-samples.zip`);
        if (failed > 0)
          fail(
            `${failed} sample${failed === 1 ? '' : 's'} couldn't be fetched — left out of the zip.`
          );
      } catch {
        fail("Couldn't build the samples zip.");
      } finally {
        zippingRun = null;
      }
    },
  };
}

interface SignedUrls {
  /** One re-read of the run for fresh signatures, shared by every caller within a few seconds. */
  refresh(): Promise<void>;
  /** The freshest signed URL known for the same blob as `url` (itself when none is newer). */
  fresh<T extends string | null | undefined>(url: T): T;
}

const KEY = Symbol('signed-urls');
/** A re-read within this long of the last one reuses it: a grid of failed tiles costs one read. */
const REFRESH_COOLDOWN_MS = 10_000;

/** Fresh signatures for the run page's samples and weights links. A finished run no longer polls, so
 *  without this it keeps the URLs of its first read until they expire. Re-reads through the seam, not
 *  the host's refresh: a failed re-read must leave the page as it is, never swap in an error page. It
 *  re-reads by itself a minute before the earliest signature on the page expires, and on demand when a
 *  tile fails to load. */
export function provideSignedUrls(detail: () => TrainingDetail): SignedUrls {
  const latest = new SvelteMap<string, string>();
  let last: { at: number; run: string; done: Promise<void> } | null = null;
  const urlsOf = (d: TrainingDetail) => d.epochs.flatMap((e) => [...e.samples, e.modelUrl]);

  const api: SignedUrls = {
    refresh() {
      const run = detail().workflowId;
      if (last && last.run === run && Date.now() - last.at < REFRESH_COOLDOWN_MS) return last.done;
      const done = backend()
        .getRunDetail(run)
        .then((next) => {
          if (detail().workflowId !== run) return;
          for (const url of urlsOf(next)) if (url) latest.set(signedPath(url), url);
        })
        .catch(() => undefined);
      last = { at: Date.now(), run, done };
      return done;
    },
    fresh(url) {
      return (url && (latest.get(signedPath(url)) as typeof url)) || url;
    },
  };
  setContext(KEY, api);

  $effect(() => {
    const delay = resignDelayMs(urlsOf(detail()).map((u) => api.fresh(u)));
    if (delay === null) return;
    // setTimeout fires at once past 2^31-1 ms; a signature weeks out is re-read at that bound instead.
    const timer = setTimeout(() => api.refresh(), Math.min(delay, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  });
  return api;
}

export function useSignedUrls(): SignedUrls | undefined {
  return getContext<SignedUrls | undefined>(KEY);
}
