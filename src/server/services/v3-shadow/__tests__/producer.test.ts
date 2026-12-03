import { describe, expect, it } from 'vitest';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { defineV3Producer, inV3Sample, parseV3Config, type V3ProducerDeps } from '../producer';

/**
 * The producer contract's gates, with the stores replaced at the process boundary: nothing is reserved or written
 * unless every gate before it passed.
 */

const DEF = {
  name: 'test_producer',
  surface: 'test_surface',
  head: 'rating',
  sha: 'abcdef012345',
  brake: FLIPT_FEATURE_FLAGS.CURATION_EXCLUSION_AUTO_FEATURE,
};
const CONFIG = { samplePercent: 100, dailyRowCap: 10, dailySpendCap: 100 };
const SUBJECT = { subjectType: 'image' as const, subjectId: '501', spend: 5 };

function fakes(over: Partial<V3ProducerDeps> = {}) {
  const calls = { eval: [] as string[][], submit: 0, insert: [] as unknown[] };
  const deps: V3ProducerDeps = {
    storeReady: async () => true,
    brakeReleased: async () => true,
    readConfig: async () => CONFIG,
    subjectAllowed: async () => true,
    evalScript: async (_script, keys, args) => {
      calls.eval.push([...keys, ...args]);
      return 0;
    },
    submit: async () => {
      calls.submit++;
      return { status: 'recorded', error: null };
    },
    insertRow: async (row) => {
      calls.insert.push(row);
    },
    now: () => new Date('2027-06-01T12:00:00Z'),
    ...over,
  };
  return { deps, calls };
}

describe('admit', () => {
  it('admits and reserves one row and the spend for the UTC day (the control)', async () => {
    const { deps, calls } = fakes();
    const result = await defineV3Producer(DEF, deps).admit(SUBJECT);
    expect(result).toEqual({ ok: true, reservation: { day: '2027-06-01', spend: 5 } });
    expect(calls.eval).toHaveLength(1);
    expect(calls.eval[0].slice(0, 2)).toEqual([
      expect.stringContaining('v3-shadow:budget:{test_producer:2027-06-01}:rows'),
      expect.stringContaining('v3-shadow:budget:{test_producer:2027-06-01}:spend'),
    ]);
  });

  it.each([
    ['store_not_ready', { storeReady: async () => false }],
    ['brake', { brakeReleased: async () => false }],
    ['cap_unset', { readConfig: async () => undefined }],
    ['cap_unset', { readConfig: async () => ({ ...CONFIG, dailySpendCap: undefined }) }],
    ['sampled_out', { readConfig: async () => ({ ...CONFIG, samplePercent: 0 }) }],
    ['not_allowed', { subjectAllowed: async () => false }],
  ] as const)('refuses %s before reserving anything', async (reason, over) => {
    const { deps, calls } = fakes(over);
    expect(await defineV3Producer(DEF, deps).admit(SUBJECT)).toEqual({ ok: false, reason });
    expect(calls.eval).toEqual([]);
  });

  it.each([
    ['row_cap', async () => 1],
    ['spend_cap', async () => 2],
    [
      'budget_unavailable',
      async () => {
        throw new Error('redis down');
      },
    ],
  ] as const)('refuses %s from the budget', async (reason, evalScript) => {
    const { deps } = fakes({ evalScript });
    expect(await defineV3Producer(DEF, deps).admit(SUBJECT)).toEqual({ ok: false, reason });
  });
});

describe('write', () => {
  const ROW = {
    subjectType: 'image' as const,
    subjectId: '501',
    contentHash: 'h',
    value: 'pg13',
    confidence: 0.9,
    scores: { pg13: 0.9, r: 0.1 },
    v1Value: 'r',
    workflowId: 'wf-1',
    predictedAt: new Date('2027-06-01T12:00:00.123Z'),
  };

  it('writes label_store, then ClickHouse under the producer question and sourceRef', async () => {
    const { deps, calls } = fakes();
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('recorded');
    expect(calls.insert).toEqual([
      expect.objectContaining({
        sourceRef: 'rating@abcdef012345',
        question: 'v3.test_surface.rating',
        createdAt: '2027-06-01 12:00:00.123',
      }),
    ]);
  });

  it('writes nothing once the brake is on', async () => {
    const { deps, calls } = fakes({ brakeReleased: async () => false });
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('brake');
    expect(calls.submit).toBe(0);
    expect(calls.insert).toEqual([]);
  });

  it('writes no ClickHouse row when the allow-list refuses the label_store write', async () => {
    const { deps, calls } = fakes({ submit: async () => ({ status: 'refused', error: null }) });
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('refused');
    expect(calls.insert).toEqual([]);
  });
});

describe('config and sampling', () => {
  it('treats a missing or out-of-range field as unset', () => {
    expect(parseV3Config(CONFIG)).toEqual(CONFIG);
    expect(parseV3Config(null)).toBeNull();
    expect(parseV3Config({ ...CONFIG, samplePercent: 101 })).toBeNull();
    expect(parseV3Config({ ...CONFIG, dailyRowCap: -1 })).toBeNull();
    expect(parseV3Config({ ...CONFIG, dailyRowCap: 1.5 })).toBeNull();
  });

  it('samples about the configured share, the same way every time', () => {
    const keys = Array.from({ length: 10_000 }, (_, i) => `image:${i}`);
    const inSample = keys.filter((k) => inV3Sample('p', k, 10));
    expect(inSample.length).toBeGreaterThan(900);
    expect(inSample.length).toBeLessThan(1100);
    expect(keys.filter((k) => inV3Sample('p', k, 10))).toEqual(inSample);
    expect(keys.some((k) => inV3Sample('p', k, 0))).toBe(false);
  });

  it('refuses a sha that is not ratingHeadSha-shaped (12 hex)', () => {
    expect(() => defineV3Producer({ ...DEF, sha: 'abcdef0123456789' }, fakes().deps)).toThrow(
      /12 hex/
    );
  });

  it('refuses a name that would not make a clean question key', () => {
    expect(() => defineV3Producer({ ...DEF, surface: 'Bad.Surface' }, fakes().deps)).toThrow(
      /surface/
    );
  });
});
