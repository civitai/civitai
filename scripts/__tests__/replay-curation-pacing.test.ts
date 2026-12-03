import { describe, expect, it } from 'vitest';
import { readCurationVectors } from '~/server/services/curation-vectors';
import { runSelector, type SelectorDeps } from '~/server/services/curation-selector.service';
import {
  onReplicaOnly,
  pacedVectorReader,
  ReplayStopped,
  StoppedByControl,
} from '../replay-curation-pacing';

/** A Qdrant that answers every retrieve after `delayMs`, recording when each call started and ended. */
function fakeQdrant(delayMs = 20) {
  const calls: { start: number; end: number; ids: number }[] = [];
  const fetch = async (_url: string, init: RequestInit) => {
    const start = performance.now();
    const ids = (JSON.parse(String(init.body)) as { ids: number[] }).ids;
    await new Promise((r) => setTimeout(r, delayMs));
    calls.push({ start, end: performance.now(), ids: ids.length });
    return new Response(JSON.stringify({ result: ids.map((id) => ({ id, vector: [id] })) }));
  };
  return { calls, read: (ids: number[]) => readCurationVectors(ids, { url: 'http://q', fetch }) };
}

const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
const GAP = 60;

describe('replay vector reads are paced and capped', () => {
  // 600 ids in one ask: the live reader would run 3 batches two at a time with no gap.
  it('makes one retrieve at a time, at least gap-ms apart, 256 ids at most', async () => {
    const q = fakeQdrant();
    const reader = pacedVectorReader({ read: q.read, gapMs: GAP, maxRetrieves: 10 });
    const got = await reader.readVectors(ids(600));

    expect(got.size).toBe(600);
    expect(q.calls.map((c) => c.ids)).toEqual([256, 256, 88]);
    const gaps = q.calls.slice(1).map((c, i) => c.start - q.calls[i].end);
    // performance.now() and setTimeout can disagree by a millisecond.
    expect(gaps.every((g) => g >= GAP - 1)).toBe(true);
  });

  it('reads each id once per run, so a second policy over the same day makes no retrieve', async () => {
    const q = fakeQdrant();
    const reader = pacedVectorReader({ read: q.read, gapMs: 0, maxRetrieves: 10 });
    await reader.readVectors(ids(300));
    const again = await reader.readVectors(ids(300));

    expect(again.size).toBe(300);
    expect(q.calls).toHaveLength(2);
    expect(reader.retrieves()).toBe(2);
  });

  it('stops before retrieve N+1 with an error the selector does not swallow', async () => {
    const q = fakeQdrant();
    const reader = pacedVectorReader({ read: q.read, gapMs: 0, maxRetrieves: 2 });
    const run = reader.readVectors(ids(3 * 256));

    await expect(run).rejects.toThrow(ReplayStopped);
    await expect(run).rejects.toThrow('retrieve cap reached (2)');
    expect(q.calls).toHaveLength(2);
  });

  it('count-only makes no Qdrant call and counts the retrieves the run would make', async () => {
    const q = fakeQdrant();
    const counting = pacedVectorReader({ read: null, gapMs: GAP, maxRetrieves: 10 });
    await counting.readVectors(ids(600));
    await counting.readVectors(ids(600));

    expect(q.calls).toHaveLength(0);
    expect(counting.retrieves()).toBe(3);
  });

  it('stops the run on a 5xx instead of skipping that day, and makes no further call', async () => {
    let calls = 0;
    const failing = pacedVectorReader({
      read: (batch) =>
        readCurationVectors(batch, {
          url: 'http://q',
          fetch: async () => {
            calls++;
            return new Response('', { status: 500 });
          },
        }),
      gapMs: 0,
      maxRetrieves: 10,
    });

    await expect(failing.readVectors(ids(600))).rejects.toThrow(
      'vector read failed: vector read answered 500'
    );
    expect(calls).toBe(1);
  });

  it('stops after a read slower than slowMs, before the next one', async () => {
    const q = fakeQdrant();
    const clock = [0, 2_500];
    const reader = pacedVectorReader({
      read: q.read,
      gapMs: 0,
      maxRetrieves: 10,
      slowMs: 2_000,
      now: () => clock.shift() ?? 0,
    });

    await expect(reader.readVectors(ids(600))).rejects.toThrow('a retrieve took 2500 ms');
    expect(q.calls).toHaveLength(1);
  });

  it('ends on the operator signal between batches, with the retrieves made so far', async () => {
    const q = fakeQdrant();
    const reader = pacedVectorReader({
      read: q.read,
      gapMs: 0,
      maxRetrieves: 10,
      stopRequested: () => q.calls.length >= 1,
    });
    const run = reader.readVectors(ids(600));

    await expect(run).rejects.toThrow(StoppedByControl);
    await expect(run).rejects.toMatchObject({ retrievesMade: 1 });
    expect(q.calls).toHaveLength(1);
  });

  // A dry-run runSelector turns any throw into a per-day skip; without the latch the replay would
  // carry on to the next day and read again after a stop.
  describe('through a dry-run runSelector', () => {
    // Synthetic head and policy, not real weights.
    const config = {
      head: JSON.stringify({ classes: ['a', 'b'], dimensions: 2, W: [4, 0, 0, 0, 4, 0] }),
      policy: JSON.stringify({ classes: ['b'], minProb: 0.9 }),
      excludedTagIds: 'none',
    };
    const deps = (readVectors: SelectorDeps['readVectors']): SelectorDeps => ({
      nonImageIds: async () => new Set<number>(),
      gateKept: async (gateIds) => new Set(gateIds),
      undoneIds: async () => new Set<number>(),
      readVectors,
      writeExclusions: () => {
        throw new Error('dry run never writes');
      },
      audit: async () => undefined,
      config,
    });
    const day = (from: number) => Array.from({ length: 10 }, (_, i) => ({ imageId: from + i }));

    it('a 5xx ends the run: the selector swallows it, the latch does not, and nothing reads again', async () => {
      let calls = 0;
      const reader = pacedVectorReader({
        read: (batch) =>
          readCurationVectors(batch, {
            url: 'http://q',
            fetch: async () => {
              calls++;
              return new Response('', { status: 500 });
            },
          }),
        gapMs: 0,
        maxRetrieves: 10,
      });
      const pass = (from: number) =>
        runSelector(day(from), true, {
          dryRun: true,
          collectionId: 0,
          userId: 0,
          deps: deps(reader.readVectors),
        });

      // The swallow this guards against, observed: the selector itself reports a skip.
      await expect(pass(1)).resolves.toMatchObject({ status: 'skip', reason: 'error' });
      await expect(reader.untilStopped(() => pass(100))).rejects.toThrow(ReplayStopped);
      await expect(reader.untilStopped(() => pass(200))).rejects.toThrow(ReplayStopped);
      expect(calls).toBe(1);
    });

    it('the operator signal ends the run with no read', async () => {
      const q = fakeQdrant();
      const reader = pacedVectorReader({
        read: q.read,
        gapMs: 0,
        maxRetrieves: 10,
        stopRequested: () => true,
      });
      const pass = () =>
        reader.untilStopped(() =>
          runSelector(day(1), true, {
            dryRun: true,
            collectionId: 0,
            userId: 0,
            deps: deps(reader.readVectors),
          })
        );

      await expect(pass()).rejects.toThrow(StoppedByControl);
      expect(q.calls).toHaveLength(0);
    });
  });
});

// The run's credentials can write; it may only read, so it must prove dbRead is a replica first.
describe('replica check before any other query', () => {
  const guarded = async (
    check: () => Promise<{ replica: boolean | null; host: string | null }[]>
  ) => {
    const lines: string[] = [];
    let ranRest = false;
    const run = onReplicaOnly(
      check,
      async () => {
        ranRest = true;
        return 0;
      },
      (line) => lines.push(line)
    );
    const outcome = await run.then(
      () => 'ran',
      (e: Error) => e.name
    );
    return { outcome, lines, ranRest };
  };

  it('a replica proceeds, and prints only the flag and the host', async () => {
    expect(await guarded(async () => [{ replica: true, host: '10.0.0.7' }])).toEqual({
      outcome: 'ran',
      lines: ['dbRead replica=true host=10.0.0.7'],
      ranRest: true,
    });
  });

  it.each([
    ['the primary', async () => [{ replica: false, host: '10.0.0.1' }]],
    ['a null answer', async () => [{ replica: null, host: null }]],
    ['no row', async () => []],
    [
      'a failed check',
      async () => {
        throw new Error('connect failed postgres://user:secret@db');
      },
    ],
  ])('%s stops the run before anything else runs', async (_, check) => {
    const r = await guarded(
      check as () => Promise<{ replica: boolean | null; host: string | null }[]>
    );
    expect(r.outcome).toBe('ReplayStopped');
    expect(r.ranRest).toBe(false);
    expect(r.lines.join('\n')).not.toContain('secret');
  });
});
