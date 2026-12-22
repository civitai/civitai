/** The send loop of maintenance-rescan.ts, with its reads and its submit passed in so it tests without a database. */
import { countResults, didNotStart, mayStart, stopReason } from './maintenance-rescan.lib';

export type RunDeps<T extends { id: number }> = {
  /** The versions and models of the run that are no longer published. */
  unpublished: () => Promise<string[]>;
  readResults: (fileIds: number[]) => Promise<(string | null)[]>;
  /** Waits for the file's turn and writes its snapshot line. A resent file's old result is removed first. */
  prepare: (file: T) => Promise<void>;
  submit: (file: T) => Promise<unknown>;
  /** Notes in the snapshot file that this submit started no scan. */
  recordNotStarted: (fileId: number, reason: string) => void;
  sleep: (ms: number) => Promise<unknown>;
  now: () => number;
  log: (message: string) => void;
};

/**
 * Sends the pending files one by one, never with more scans open than the limits allow, and then
 * waits for the results. A read that fails is tried again, so one database or Redis error does not
 * end a run while its scans are going.
 */
export async function sendRescans<T extends { id: number }>(
  {
    pending,
    alreadySent,
    execute,
    maxFailures,
    maxFlagged,
    resultWaitMs,
    pollMs,
    readTries = 10,
  }: {
    pending: T[];
    /** The files that may have a scan running or done, from the snapshot file. */
    alreadySent: Iterable<number>;
    execute: boolean;
    maxFailures: number;
    maxFlagged: number;
    resultWaitMs: number;
    pollMs: number;
    readTries?: number;
  },
  deps: RunDeps<T>
) {
  const sent = new Set(alreadySent);
  const submitted: number[] = [];
  const notStarted: { id: number; reason: string }[] = [];
  const uncertain: { id: number; reason: string }[] = [];

  const retry = async <R>(read: () => Promise<R>): Promise<R> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (e) {
        if (attempt >= readTries) throw e;
        deps.log(`read failed, try ${attempt} of ${readTries}: ${(e as Error).message}`);
        await deps.sleep(pollMs);
      }
    }
  };

  const check = () =>
    retry(async () => {
      const counts = countResults(await deps.readResults([...sent]));
      const rule = { counts, submitFailures: notStarted.length, maxFailures, maxFlagged };
      return {
        counts,
        stop: stopReason({ ...rule, unpublished: await deps.unpublished() }),
        ready: mayStart(rule),
        inFlight: counts['in-flight'] ?? 0,
      };
    });
  type State = Awaited<ReturnType<typeof check>>;

  const waitFor = async (done: (state: State) => boolean) => {
    const deadline = deps.now() + resultWaitMs;
    for (;;) {
      const state = await check();
      if (done(state)) return { state, timedOut: undefined };
      if (deps.now() >= deadline) {
        const minutes = resultWaitMs / 60_000;
        const timedOut = `${state.inFlight} scans still have no result after ${minutes} minutes`;
        return { state, timedOut };
      }
      await deps.sleep(pollMs);
    }
  };

  let state = await check();
  let stopped = state.stop;
  if (!execute) return { submitted, notStarted, uncertain, results: state.counts, stopped };

  let timedOut: string | undefined;
  for (const file of stopped ? [] : pending) {
    ({ state, timedOut } = await waitFor((s) => !!s.stop || s.ready));
    stopped = state.stop ?? timedOut;
    if (stopped) break;
    await retry(() => deps.prepare(file));
    // Counted before the submit: whatever that throws, a scan may be running.
    sent.add(file.id);
    try {
      await deps.submit(file);
      submitted.push(file.id);
    } catch (e) {
      const reason = (e as Error).message ?? String(e);
      if (didNotStart(e)) {
        sent.delete(file.id);
        notStarted.push({ id: file.id, reason });
        deps.recordNotStarted(file.id, reason);
      } else uncertain.push({ id: file.id, reason });
    }
    deps.log(
      `submitted ${submitted.length}, not started ${notStarted.length}, uncertain ${uncertain.length}`
    );
  }
  // Also after a stop, so the printed results are final unless this wait or the last one ran out.
  if (!timedOut) {
    ({ state, timedOut } = await waitFor((s) => s.inFlight === 0));
    stopped ??= state.stop ?? timedOut;
  }
  return { submitted, notStarted, uncertain, results: state.counts, stopped };
}
