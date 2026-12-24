import { getContext, setContext } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { backend } from '$lib/host';
import { fetchSampleBlob, sampleReadableThroughRun } from '$lib/reuse';
import { buildDatasetZip, saveBlob } from '$lib/dataset-zip';
import {
  runFileStem,
  sampleZipEntries,
  settingsFileName,
  type TrainingDetail,
} from '$lib/data/trainingRows';
import { lossCsv } from '$lib/loss';
import { readRunLog, runLogFile, type LogSection } from '$lib/run-log';
import { resignDelayMs, signedPath } from '$lib/stable-src';

const readable = (d: TrainingDetail) =>
  sampleZipEntries(d).filter((e) => sampleReadableThroughRun(e.url));

/** "Samples (.zip)": every epoch's samples with their prompts, zipped in the browser like the dataset.
 *  Only samples readable through the run are zipped, so a legacy run with none never shows it.
 *  State belongs to the run it was started for, so another run's page never shows it. */
export function samplesZip(detail: () => TrainingDetail) {
  let zippingRun = $state<string | null>(null);
  let failure = $state<{ run: string; message: string } | null>(null);
  const current = () => detail().workflowId;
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

export type RunExtra = 'log' | 'loss' | 'all';

/** The finished run's "Log (.txt)", "Loss (.csv)" and "Extras (.zip)" downloads, read back from its
 *  epochs' traces on click. Extras bundles the samples (under `samples/`, as "Samples (.zip)" lays them
 *  out), the settings JSON, the log and the loss CSV. A live run has no complete trace to read, and a
 *  run with no traces has no log, so neither offers them. State belongs to the run it was started for,
 *  like `samplesZip`. Call during component init: leaving the page aborts a read in progress. */
export function runExtras(detail: () => TrainingDetail) {
  let working = $state<{ run: string; kind: RunExtra } | null>(null);
  let failure = $state<{ run: string; message: string } | null>(null);
  // A finished run's traces don't change, so a fully read log serves every later click.
  let cached: { run: string; sections: LogSection[] } | null = null;
  const destroyed = new AbortController();
  $effect(() => () => destroyed.abort());
  const current = () => detail().workflowId;
  async function sectionsOf(d: TrainingDetail): Promise<LogSection[]> {
    const run = d.workflowId;
    if (cached?.run === run) return cached.sections;
    const sections = await readRunLog(
      () => (detail().workflowId === run ? detail().traces : d.traces),
      destroyed.signal
    );
    if (sections.every((s) => s.readable)) cached = { run, sections };
    return sections;
  }
  return {
    get available() {
      return detail().state !== 'training' && detail().traces.length > 0;
    },
    get working(): RunExtra | null {
      return working?.run === current() ? working.kind : null;
    },
    get error() {
      return failure?.run === current() ? failure.message : '';
    },
    async run(kind: RunExtra) {
      const d = detail();
      if (working) return;
      const run = d.workflowId;
      working = { run, kind };
      failure = null;
      const problems: string[] = [];
      try {
        const sections = await sectionsOf(d);
        if (destroyed.signal.aborted) return;
        const unreadable = sections.filter((s) => !s.readable).map((s) => `E${s.epoch}`);
        if (unreadable.length) problems.push(`Couldn't read the log for ${unreadable.join(', ')}.`);
        const log = runLogFile(sections, d.name, d.base);
        const loss = lossCsv(sections) || null;
        const stem = runFileStem(d.name, d.base);

        if (kind === 'log') {
          if (!log)
            return void (failure = { run, message: 'No log lines were recorded for this run.' });
          saveBlob(new Blob([log.text], { type: 'text/plain' }), log.fileName);
        } else if (kind === 'loss') {
          if (!loss)
            return void (failure = {
              run,
              message: 'No loss readings were recorded for this run.',
            });
          saveBlob(new Blob([loss], { type: 'text/csv' }), `${stem}-loss.csv`);
        } else {
          const files: Record<string, string> = {
            [settingsFileName(d.name, d.base)]: JSON.stringify(d.settings, null, 2),
          };
          if (log) files[log.fileName] = log.text;
          if (loss) files[`${stem}-loss.csv`] = loss;
          const { blob, failed } = await buildDatasetZip(
            readable(d).map((e) => ({
              ...e,
              base: `samples/${e.base}`,
              load: () => fetchSampleBlob(e.url, run),
            })),
            '',
            files
          );
          if (failed > 0)
            problems.push(
              `${failed} sample${
                failed === 1 ? '' : 's'
              } couldn't be fetched — left out of the zip.`
            );
          if (blob) saveBlob(blob, `${stem}-extras.zip`);
        }
        if (problems.length) failure = { run, message: problems.join(' ') };
      } catch {
        failure = { run, message: "Couldn't build the download." };
      } finally {
        working = null;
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
