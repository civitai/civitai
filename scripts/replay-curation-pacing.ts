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
 * - `StoppedByControl` (a clean stop): the operator's signal, `stopRequested()`.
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

  const readVectors = async (ids: number[]) => {
    const todo = [...new Set(ids)].filter((id) => !seen.has(id));
    for (let i = 0; i < todo.length; i += BATCH_SIZE) {
      const batch = todo.slice(i, i + BATCH_SIZE);
      if (retrieves >= maxRetrieves)
        throw new ReplayStopped(`retrieve cap reached (${maxRetrieves}); replay stopped`);
      if (read && retrieves > 0) await sleep(gapMs);
      if (read && stopRequested()) throw new StoppedByControl(retrieves);
      retrieves++;
      if (read) {
        const start = now();
        let got: Map<number, number[]>;
        try {
          got = await read(batch);
        } catch (e) {
          // VectorReadError messages carry a status code or nothing; never an id.
          throw new ReplayStopped(`vector read failed: ${(e as Error).message}; replay stopped`);
        }
        const took = now() - start;
        if (took > slowMs)
          throw new ReplayStopped(
            `a retrieve took ${Math.round(took)} ms (> ${slowMs}); replay stopped`
          );
        for (const [id, v] of got) vectors.set(id, v);
      }
      for (const id of batch) seen.add(id);
    }
    return new Map(ids.flatMap((id) => (vectors.has(id) ? [[id, vectors.get(id)!]] : [])));
  };

  return { readVectors, retrieves: () => retrieves };
}
