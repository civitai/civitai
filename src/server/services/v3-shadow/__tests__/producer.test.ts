import { describe, expect, it } from 'vitest';
import { V3_SOURCE_REF_PATTERN } from '@civitai/db-queries/v3-shadow';
import { FLIPT_FEATURE_FLAGS } from '~/server/flipt/client';
import { createLuaRedis } from '~/server/utils/__tests__/redis-lua-harness';
import {
  budgetKeys,
  defineV3Producer,
  inV3Sample,
  parseV3Config,
  RELEASE_SCRIPT,
  RESERVE_SCRIPT,
  type V3ProducerDeps,
} from '../producer';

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
  const calls = {
    eval: [] as string[][],
    submit: [] as unknown[],
    insert: [] as unknown[],
    delete: [] as unknown[],
  };
  const deps: V3ProducerDeps = {
    storeReady: async () => true,
    brakeReleased: async () => true,
    readConfig: async () => CONFIG,
    subjectRoute: async () => 'general',
    evalScript: async (_script, keys, args) => {
      calls.eval.push([...keys, ...args]);
      return 0;
    },
    submit: async (p) => {
      calls.submit.push(p);
      return { status: 'recorded', error: null };
    },
    insertRow: async (row) => {
      calls.insert.push(row);
    },
    deleteRow: async (key) => {
      calls.delete.push(key);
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
    // keys, then [rowCap, spendCap, spend, ttl seconds]
    expect(calls.eval).toEqual([
      [
        'v3-shadow:budget:{test_producer:2027-06-01}:rows',
        'v3-shadow:budget:{test_producer:2027-06-01}:spend',
        '10',
        '100',
        '5',
        '172800',
      ],
    ]);
  });

  it.each<[string, Partial<V3ProducerDeps>]>([
    ['store_not_ready', { storeReady: async () => false }],
    ['brake', { brakeReleased: async () => false }],
    ['cap_unset', { readConfig: async () => undefined }],
    ['cap_unset', { readConfig: async () => ({ ...CONFIG, dailySpendCap: undefined }) }],
    ['sampled_out', { readConfig: async () => ({ ...CONFIG, samplePercent: 0 }) }],
    ['restricted', { subjectRoute: async () => 'restricted' }],
    // A route added later is restricted until this code knows it.
    ['restricted', { subjectRoute: async () => 'restricted_x' }],
    [
      'store_not_ready',
      {
        storeReady: async () => {
          throw new Error('db down');
        },
      },
    ],
    [
      'restricted',
      {
        subjectRoute: async () => {
          throw new Error('db down');
        },
      },
    ],
  ])('refuses %s before reserving anything', async (reason, over) => {
    const { deps, calls } = fakes(over);
    expect(await defineV3Producer(DEF, deps).admit(SUBJECT)).toEqual({ ok: false, reason });
    expect(calls.eval).toEqual([]);
  });

  it.each<[string, V3ProducerDeps['evalScript']]>([
    ['row_cap', async () => 1],
    ['spend_cap', async () => 2],
    [
      'budget_unavailable',
      async () => {
        throw new Error('redis down');
      },
    ],
  ])('refuses %s from the budget', async (reason, evalScript) => {
    const { deps } = fakes({ evalScript });
    expect(await defineV3Producer(DEF, deps).admit(SUBJECT)).toEqual({ ok: false, reason });
  });

  it('refuses a script answer it does not know, as the budget being unavailable', async () => {
    const { deps } = fakes({ evalScript: async () => 7 });
    expect(await defineV3Producer(DEF, deps).admit(SUBJECT)).toEqual({
      ok: false,
      reason: 'budget_unavailable',
    });
  });

  // A negative spend would give budget back and raise the day's cap.
  it.each([-1, 1.5, Number.NaN])('throws on a spend of %s, reserving nothing', async (spend) => {
    const { deps, calls } = fakes();
    await expect(defineV3Producer(DEF, deps).admit({ ...SUBJECT, spend })).rejects.toThrow(
      /whole non-negative/
    );
    expect(calls.eval).toEqual([]);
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
    // The question must start 'v3.': every V3 delete, the sweep and the feed filters key on it.
    expect(calls.submit).toEqual([
      {
        subjectType: 'image',
        subjectId: '501',
        contentHash: 'h',
        question: 'v3.test_surface.rating',
        value: 'pg13',
        modelRef: 'rating@abcdef012345',
        sourceRef: 'rating@abcdef012345/test_surface',
        predictedAt: ROW.predictedAt,
        confidence: 0.9,
        scores: { pg13: 0.9, r: 0.1 },
        detail: { workflowId: 'wf-1' },
      },
    ]);
    expect(calls.insert).toEqual([
      {
        sourceRef: 'rating@abcdef012345/test_surface',
        subjectType: 'image',
        subjectId: '501',
        question: 'v3.test_surface.rating',
        surface: 'test_surface',
        value: 'pg13',
        confidence: 0.9,
        scores: { pg13: 0.9, r: 0.1 },
        v1Value: 'r',
        workflowId: 'wf-1',
        createdAt: '2027-06-01 12:00:00.123',
      },
    ]);
    expect(calls.delete).toEqual([]);
  });

  it('keeps the label_store row and its status when ClickHouse fails', async () => {
    const { deps, calls } = fakes({
      insertRow: async () => {
        throw new Error('ch down');
      },
    });
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('recorded');
    expect(calls.submit).toHaveLength(1);
  });

  it.each(['duplicate', 'rejected'] as const)(
    'writes no ClickHouse row for a %s prediction',
    async (status) => {
      const { deps, calls } = fakes({ submit: async () => ({ status, error: null }) });
      expect(await defineV3Producer(DEF, deps).write(ROW)).toBe(status);
      expect(calls.insert).toEqual([]);
    }
  );

  it('writes nothing once the brake is on', async () => {
    const { deps, calls } = fakes({ brakeReleased: async () => false });
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('brake');
    expect(calls.submit).toEqual([]);
    expect(calls.insert).toEqual([]);
  });

  it('writes no ClickHouse row when the router restricts the label_store write', async () => {
    const { deps, calls } = fakes({ submit: async () => ({ status: 'restricted', error: null }) });
    expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('restricted');
    expect(calls.insert).toEqual([]);
  });

  it('differs per surface on one head, in label_store and ClickHouse, so one surface undoes alone', async () => {
    const refs: string[] = [];
    for (const surface of ['uploads', 'training']) {
      const { deps, calls } = fakes();
      await defineV3Producer({ ...DEF, surface }, deps).write(ROW);
      const submitted = calls.submit as { sourceRef: string; modelRef: string }[];
      const inserted = calls.insert as { sourceRef: string }[];
      expect(inserted[0].sourceRef).toBe(submitted[0].sourceRef);
      expect(submitted[0].modelRef).toBe('rating@abcdef012345');
      refs.push(submitted[0].sourceRef);
    }
    expect(refs).toEqual(['rating@abcdef012345/uploads', 'rating@abcdef012345/training']);
    // The undo script takes nothing narrower or wider than one surface's run.
    expect(refs.every((r) => V3_SOURCE_REF_PATTERN.test(r))).toBe(true);
    expect(V3_SOURCE_REF_PATTERN.test('rating@abcdef012345')).toBe(false);
  });

  it.each(['restricted', 'restricted_x', 'a failed route read'])(
    'deletes the ClickHouse row it just wrote when the subject is no longer general (%s)',
    async (route) => {
      // The sweep finds subjects only through label_store, so a row it missed would be orphaned.
      const { deps, calls } = fakes({
        subjectRoute: async () => {
          if (route === 'a failed route read') throw new Error('db down');
          return route;
        },
      });
      expect(await defineV3Producer(DEF, deps).write(ROW)).toBe('restricted');
      expect(calls.insert).toHaveLength(1);
      expect(calls.delete).toEqual([
        {
          subjectType: 'image',
          subjectId: '501',
          sourceRef: 'rating@abcdef012345/test_surface',
          question: 'v3.test_surface.rating',
        },
      ]);
    }
  );
});

describe('release', () => {
  it("runs the release script on the reservation's day keys and spend", async () => {
    const scripts: string[] = [];
    const { deps, calls } = fakes({
      evalScript: async (script, keys, args) => {
        scripts.push(script);
        calls.eval.push([...keys, ...args]);
        return 0;
      },
    });
    await defineV3Producer(DEF, deps).release({ day: '2027-05-31', spend: 5 });
    expect(scripts).toEqual([RELEASE_SCRIPT]);
    expect(calls.eval).toEqual([[...budgetKeys(DEF.name, '2027-05-31'), '5']]);
  });

  it('swallows a failed release: the budget expires with its day', async () => {
    const { deps } = fakes({
      evalScript: async () => {
        throw new Error('redis down');
      },
    });
    await expect(
      defineV3Producer(DEF, deps).release({ day: '2027-05-31', spend: 5 })
    ).resolves.toBeUndefined();
  });
});

describe('callbackOpen', () => {
  it('drops a result once the brake is on', async () => {
    expect(await defineV3Producer(DEF, fakes().deps).callbackOpen()).toBe(true);
    const braked = fakes({ brakeReleased: async () => false }).deps;
    expect(await defineV3Producer(DEF, braked).callbackOpen()).toBe(false);
  });
});

describe('the budget scripts, run as Lua', () => {
  const [ROWS, SPEND] = budgetKeys('p', '2027-06-01');
  const reserve = (lua: ReturnType<typeof createLuaRedis>, spend: number) =>
    lua.eval(RESERVE_SCRIPT, {
      keys: [ROWS, SPEND],
      arguments: ['2', '10', String(spend), '172800'],
    });

  it('reserves up to the row cap, then refuses with 1, counting nothing more', async () => {
    const lua = createLuaRedis(0);
    expect(await reserve(lua, 1)).toBe(0);
    expect(await reserve(lua, 1)).toBe(0);
    expect(await reserve(lua, 1)).toBe(1);
    expect([lua.string(ROWS), lua.string(SPEND)]).toEqual(['2', '2']);
    expect(lua.pttl(ROWS)).toBe(172_800_000);
    expect(lua.pttl(SPEND)).toBe(172_800_000);
    expect(lua.errors).toEqual([]);
  });

  it('refuses with 2 when the spend would pass its cap, an exact fit passing', async () => {
    const lua = createLuaRedis(0);
    expect(await reserve(lua, 11)).toBe(2);
    expect(await reserve(lua, 10)).toBe(0);
    expect(await reserve(lua, 0)).toBe(0);
    expect(await reserve(lua, 1)).toBe(1);
    expect([lua.string(ROWS), lua.string(SPEND)]).toEqual(['2', '10']);
  });

  it('release gives back one row and its spend, and creates nothing once the day expired', async () => {
    const lua = createLuaRedis(0);
    await reserve(lua, 4);
    await lua.eval(RELEASE_SCRIPT, { keys: [ROWS, SPEND], arguments: ['4'] });
    expect([lua.string(ROWS), lua.string(SPEND)]).toEqual(['0', '0']);
    lua.nowMs += 172_800_001;
    await lua.eval(RELEASE_SCRIPT, { keys: [ROWS, SPEND], arguments: ['4'] });
    expect([lua.string(ROWS), lua.string(SPEND)]).toEqual([undefined, undefined]);
    expect(lua.errors).toEqual([]);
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
