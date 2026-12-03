/**
 * Paced vector reads for `replay-curation-selector.ts`. The live reader (`readVectors`) runs
 * batches two at a time with no gap; the replay instead makes one retrieve at a time, at most
 * `BATCH_SIZE` ids each, `gapMs` apart. Each id is fetched once per run, so replaying several
 * policies costs no more reads than one.
 *
 * Stops, all checked between retrieves:
 * - `ReplayStopped` (exit non-zero): the retrieve cap, a failed read (5xx included), or one read
 *   slower than `slowMs`. Not a `VectorReadError`, which the selector would turn into a skip and
 *   carry on to the next day.
 * - `StoppedByControl`: the operator's signal, `stopRequested()`.
 * A dry-run `runSelector` turns any throw into a per-day `skip`, so a stop is also latched: every
 * later read throws it again without calling Qdrant, and `untilStopped` rethrows it after the
 * selector returns, which is what actually ends the run.
 */
const BATCH_SIZE = 256;

export class ReplayStopped extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReplayStopped';
  }
}

export class StoppedByControl extends Error {
  constructor(readonly retrievesMade: number) {
    super('STOPPED_BY_CONTROL');
    this.name = 'StoppedByControl';
  }
}

type Read = (ids: number[]) => Promise<Map<number, number[]>>;
type Stop = ReplayStopped | StoppedByControl;

export function pacedVectorReader({
  read,
  gapMs,
  maxRetrieves,
  slowMs = 2_000,
  stopRequested = () => false,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => performance.now(),
}: {
  /** One retrieve. Null counts the calls a run would make, without making any. */
  read: Read | null;
  gapMs: number;
  maxRetrieves: number;
  slowMs?: number;
  stopRequested?: () => boolean;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
}) {
  const vectors = new Map<number, number[]>();
  const seen = new Set<number>();
  let retrieves = 0;
  let stop: Stop | null = null;
  const halt = (e: Stop) => {
    stop = e;
    return e;
  };

  const readVectors = async (ids: number[]) => {
    if (stop) throw stop;
    const todo = [...new Set(ids)].filter((id) => !seen.has(id));
    for (let i = 0; i < todo.length; i += BATCH_SIZE) {
      const batch = todo.slice(i, i + BATCH_SIZE);
      if (retrieves >= maxRetrieves)
        throw halt(new ReplayStopped(`retrieve cap reached (${maxRetrieves}); replay stopped`));
      if (read && retrieves > 0) await sleep(gapMs);
      if (read && stopRequested()) throw halt(new StoppedByControl(retrieves));
      retrieves++;
      if (read) {
        const start = now();
        let got: Map<number, number[]>;
        try {
          got = await read(batch);
        } catch (e) {
          // VectorReadError messages carry a status code or nothing; never an id.
          throw halt(
            new ReplayStopped(`vector read failed: ${(e as Error).message}; replay stopped`)
          );
        }
        const took = now() - start;
        if (took > slowMs)
          throw halt(
            new ReplayStopped(
              `a retrieve took ${Math.round(took)} ms (> ${slowMs}); replay stopped`
            )
          );
        for (const [id, v] of got) vectors.set(id, v);
      }
      for (const id of batch) seen.add(id);
    }
    return new Map(ids.flatMap((id) => (vectors.has(id) ? [[id, vectors.get(id)!]] : [])));
  };

  /** Runs one selector pass, then rethrows a stop it swallowed. */
  const untilStopped = async <T>(pass: () => Promise<T>) => {
    const result = await pass();
    if (stop) throw stop;
    return result;
  };

  return { readVectors, untilStopped, retrieves: () => retrieves };
}

type ReplicaRow = { replica: boolean | null; host: string | null };

/**
 * Runs `rest` only when `dbRead` reached a read replica, checked before any other query and printed
 * as `dbRead replica=<bool> host=<ip>` (never the URL). The run's credentials can write; this is the
 * readback that its reads went to the replica. Not a replica, null, or a failed check: no `rest`.
 */
export async function onReplicaOnly<T>(
  check: () => Promise<ReplicaRow[]>,
  rest: () => Promise<T>,
  print: (line: string) => void = console.log
) {
  let row: ReplicaRow | undefined;
  try {
    [row] = await check();
  } catch {
    print('dbRead replica=error');
    throw new ReplayStopped('dbRead replica check failed; replay stopped');
  }
  print(`dbRead replica=${row?.replica ?? null} host=${row?.host ?? null}`);
  if (row?.replica !== true) throw new ReplayStopped('dbRead is not a replica; replay stopped');
  return rest();
}
