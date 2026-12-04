import { describe, expect, it } from 'vitest';
import { VectorReadError } from '@civitai/shared/vector-read';
import { runSelector, type SelectorDeps } from '~/server/services/curation-selector.service';

// Synthetic head and policy, not real weights: class "a" reads dim 0, class "b" dim 1; "b" pre-empts.
const config = {
  head: JSON.stringify({ classes: ['a', 'b'], dimensions: 2, W: [4, 0, 0, 0, 4, 0] }),
  policy: JSON.stringify({ classes: ['b'], minProb: 0.9 }),
  excludedTagIds: '900001',
};

const CONTROL = 1; // passes the gate, has a vector, scores "a": stays picked
const GATE_FAILED = 2;
const NO_VECTOR = 3;
const PREEMPT = 4;
const candidates = [CONTROL, GATE_FAILED, NO_VECTOR, PREEMPT].map((imageId) => ({ imageId }));

function fakes(over: Partial<SelectorDeps> = {}) {
  const calls = { vectorIds: [] as number[][], written: [] as number[][], audit: [] as unknown[] };
  const deps: SelectorDeps = {
    nonImageIds: async () => new Set<number>(),
    undoneIds: async () => new Set<number>(),
    gateKept: async (ids) => new Set(ids.filter((id) => id !== GATE_FAILED)),
    readVectors: async (ids) => {
      calls.vectorIds.push(ids);
      return new Map([
        [CONTROL, [1, 0]],
        [PREEMPT, [0, 1]],
      ]);
    },
    writeExclusions: async (ids) => {
      calls.written.push(ids);
      return ids.map((imageId) => ({ imageId }));
    },
    audit: async (rows) => {
      calls.audit.push(...rows);
    },
    config,
    ...over,
  };
  return { deps, calls };
}

const run = (flag: boolean | null, deps: SelectorDeps, dryRun = false) =>
  runSelector(candidates, flag, { dryRun, collectionId: 107, userId: 42, deps });
const ids = (r: { candidates: { imageId: number }[] }) => r.candidates.map((c) => c.imageId);

describe('runSelector', () => {
  it('flag true: drops gate-failed, no-vector and pre-empted candidates; writes only pre-empts', async () => {
    const { deps, calls } = fakes();
    const r = await run(true, deps);
    expect(ids(r)).toEqual([CONTROL]);
    expect(r).toMatchObject({
      status: 'ran',
      gateFailed: 1,
      noVector: 1,
      preempted: 1,
      written: 1,
    });
    expect(calls.written).toEqual([[PREEMPT]]);
    // The gate-failed id is never sent to Qdrant.
    expect(calls.vectorIds).toEqual([[CONTROL, NO_VECTOR, PREEMPT]]);
    expect(calls.audit).toEqual([
      { imageId: CONTROL, decision: 'keep', applied: true },
      { imageId: PREEMPT, decision: 'preempt', applied: true },
      { imageId: GATE_FAILED, decision: 'gateFailed', applied: true },
      { imageId: NO_VECTOR, decision: 'noVector', applied: true },
    ]);
  });

  // Decided for v1 (civitai/civitai#11123): the gate and head are image-only, so a video is out of
  // auto-feature on purpose, counted on its own rather than buried in gateFailed.
  it('excludes a video by name: counted, audited, never gated or read from Qdrant', async () => {
    const VIDEO = 9;
    const gated: number[][] = [];
    const { deps, calls } = fakes({
      nonImageIds: async () => new Set([VIDEO]),
      gateKept: async (ids) => {
        gated.push(ids);
        return new Set(ids);
      },
    });
    const r = await runSelector([{ imageId: CONTROL }, { imageId: VIDEO }], true, {
      dryRun: false,
      collectionId: 107,
      userId: 42,
      deps,
    });
    expect(ids(r)).toEqual([CONTROL]);
    expect(r).toMatchObject({ status: 'ran', videoExcluded: 1, gateFailed: 0 });
    expect(gated).toEqual([[CONTROL]]);
    expect(calls.vectorIds).toEqual([[CONTROL]]);
    expect(calls.audit).toContainEqual({
      imageId: VIDEO,
      decision: 'videoExcluded',
      applied: true,
    });
  });

  // Decided in civitai/civitai#11123: a moderator's undo sticks. Without this the head pre-empts the
  // undone image again on every live run, and the undo changes nothing.
  it('keeps a pre-empt whose exclusion by this policy was undone, and writes nothing for it', async () => {
    const { deps, calls } = fakes({
      undoneIds: async (ids) => new Set(ids.filter((id) => id === PREEMPT)),
    });
    const r = await run(true, deps);
    expect(ids(r)).toEqual([CONTROL, PREEMPT]);
    expect(r).toMatchObject({ status: 'ran', preempted: 0, written: 0 });
    expect(calls.written).toEqual([]);
    expect(calls.audit).toContainEqual({ imageId: PREEMPT, decision: 'keep', applied: true });
  });

  it('an undo never makes a gate-failed image pickable', async () => {
    const { deps } = fakes({
      gateKept: async (ids) => new Set(ids.filter((id) => id !== PREEMPT && id !== GATE_FAILED)),
      undoneIds: async (ids) => new Set(ids),
    });
    const r = await run(true, deps);
    expect(ids(r)).toEqual([CONTROL]);
    expect(r).toMatchObject({ status: 'ran', gateFailed: 2, preempted: 0 });
  });

  it('flag null: gate only; no Qdrant read, no head, no rows', async () => {
    const { deps, calls } = fakes();
    const r = await run(null, deps);
    expect(ids(r)).toEqual([CONTROL, NO_VECTOR, PREEMPT]);
    expect(r).toMatchObject({ status: 'ran', gateFailed: 1, noVector: 0, preempted: 0 });
    expect(calls.vectorIds).toEqual([]);
    expect(calls.written).toEqual([]);
  });

  it('flag false (the kill): returns the candidates untouched and calls nothing', async () => {
    const { deps, calls } = fakes({
      gateKept: () => Promise.reject(new Error('gate read on kill')),
    });
    const r = await run(false, deps);
    expect(r).toEqual({ status: 'off', candidates });
    expect(calls.audit).toEqual([]);
  });

  it('a Qdrant timeout skips the run and writes nothing', async () => {
    const { deps, calls } = fakes({
      readVectors: () => Promise.reject(new VectorReadError('timeout')),
    });
    const r = await run(true, deps);
    expect(r).toMatchObject({ status: 'skip', reason: 'vector-read-failed' });
    expect(calls.written).toEqual([]);
    expect(calls.audit).toEqual([]);
  });

  it('dry run: audits every decision unapplied, returns the candidates unchanged, writes nothing', async () => {
    const { deps, calls } = fakes();
    const r = await run(true, deps, true);
    expect(ids(r)).toEqual([CONTROL, GATE_FAILED, NO_VECTOR, PREEMPT]);
    expect(r).toMatchObject({ gateFailed: 1, noVector: 1, preempted: 1, written: 0 });
    expect(calls.written).toEqual([]);
    expect(calls.audit).toHaveLength(4);
    expect(calls.audit.every((a) => (a as { applied: boolean }).applied === false)).toBe(true);
  });

  // Ruled with the gate's read grant (civitai/civitai#11123): a refused gate read is never servable. Live, it throws
  // and the run picks nothing; only a shadow run carries on, unchanged.
  it('a gate privilege error fails closed live, and is a skip in shadow', async () => {
    const gateDown = { gateKept: () => Promise.reject(new Error('permission denied')) };
    const shadow = await run(true, fakes(gateDown).deps, true);
    expect(shadow).toMatchObject({ status: 'skip', reason: 'error', candidates });
    await expect(run(true, fakes(gateDown).deps)).rejects.toThrow('permission denied');
  });

  it('a failed exclusion write leaves no audit row claiming it applied', async () => {
    const { deps, calls } = fakes({
      writeExclusions: () => Promise.reject(new Error('insert failed')),
    });
    await expect(run(true, deps)).rejects.toThrow('insert failed');
    expect(calls.audit).toEqual([]);
  });

  it('a blank private tag list counts as unset', async () => {
    const { deps } = fakes({ config: { ...config, excludedTagIds: ' , ' } });
    expect(await run(null, deps)).toMatchObject({ status: 'skip', reason: 'unconfigured' });
  });

  it("an explicit 'none' runs the gate with no private tags", async () => {
    const { deps } = fakes({ config: { ...config, excludedTagIds: 'none' } });
    expect(await run(null, deps)).toMatchObject({ status: 'ran' });
  });

  it('missing private config skips rather than running without the gate', async () => {
    const { deps } = fakes({ config: { ...config, excludedTagIds: undefined } });
    expect(await run(null, deps)).toMatchObject({ status: 'skip', reason: 'unconfigured' });
    const noHead = fakes({ config: { ...config, head: undefined } }).deps;
    expect(await run(true, noHead)).toMatchObject({ status: 'skip', reason: 'unconfigured' });
  });
});
