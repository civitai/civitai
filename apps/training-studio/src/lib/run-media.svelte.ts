import { getContext, setContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { backend } from '$lib/host';
import { fetchSampleBlob, sampleReadableThroughRun } from '$lib/reuse';
import { buildDatasetZip, saveBlob } from '$lib/dataset-zip';
import { runFileStem, sampleZipEntries, type TrainingDetail } from '$lib/data/trainingRows';
import { resignDelayMs, signedPath } from '$lib/stable-src';

/** "Samples (.zip)": every epoch's samples with their prompts, zipped in the browser like the dataset.
 *  Only samples readable through the run are zipped, so a legacy run with none never shows it.
 *  State belongs to the run it was started for, so another run's page never shows it. */
export function samplesZip(detail: () => TrainingDetail) {
  let zippingRun = $state<string | null>(null);
  let failure = $state<{ run: string; message: string } | null>(null);
  const current = () => detail().workflowId;
  const readable = (d: TrainingDetail) =>
    sampleZipEntries(d).filter((e) => sampleReadableThroughRun(e.url));
  return {
    get available() {
      return readable(detail()).length > 0;
    },
    get zipping() {
      return zippingRun === current();
    },
    get error() {
      return failure?.run === current() ? failure.message : '';
    },
    async run() {
      const d = detail();
      const entries = readable(d);
      if (zippingRun || !entries.length) return;
      const run = d.workflowId;
      zippingRun = run;
      failure = null;
      const fail = (message: string) => (failure = { run, message });
      try {
        const { blob, failed } = await buildDatasetZip(
          entries.map((e) => ({ ...e, load: () => fetchSampleBlob(e.url, run) }))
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
  /** One re-read of the run for fresh signatures, shared by every caller within `REFRESH_COOLDOWN_MS`. */
  refresh(): Promise<void>;
  /** The freshest signed URL known for the same blob as `url` (itself when none is newer). */
  fresh<T extends string | null | undefined>(url: T): T;
}

const KEY = Symbol('signed-urls');
/** A re-read within this long of the last one reuses it: a grid of failed tiles costs one read. */
const REFRESH_COOLDOWN_MS = 10_000;

/** Fresh signatures for the run page's samples and weights links: a finished run no longer polls.
 *  Re-reads through the seam, not the host's refresh, so a failed re-read never swaps in an error page. */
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
