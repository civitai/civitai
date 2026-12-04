import { describe, expect, it, vi } from 'vitest';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type { Workflow } from '@civitai/orchestration-client';
import type { RecipeRunsCall, RecipeRunsResult } from '~/server/services/blocks/recipe-runs.client';
import type { RecipeRunsReader } from '~/server/services/blocks/recipe-runs.read';
import {
  mirrorFinalAttempt,
  mirrorFinalFromLedger,
  GONE_CONFIRM_MS,
  noteWorkflowGone,
  clearWorkflowGone,
  pipeAuthorizationsFromEnv,
  runKeyFor,
  runRecipeRunnerLoop,
  STUCK_SUBMITTING_MS,
  stillShadow,
  verdictFromOutput,
  type RecipeRunnerLoopDeps,
  type ShadowCheck,
  type SubmitResult,
} from '~/server/services/blocks/recipe-runner-loop.service';
import { runnerRequestSchema } from '~/server/services/blocks/runner-mint-handler';
import { standingRunId } from '~/server/services/blocks/runner-mint.service';

vi.mock('~/env/server', () => ({ env: { LOGGING: [] } }));

const P = 'urn:data.civitai.com:recipe-runs/pipes/';
const R = 'urn:data.civitai.com:recipe-runs/reports/';
const RUN = 'urn:data.civitai.com:recipe-runs/runs/';
const recipe = { urn: 'urn:air:recipe:spam', digest: 'sha256:abcdef12' };
const pipe = (over: Record<string, unknown> = {}) => ({
  reportType: 'Spam',
  recipe,
  mode: 'shadow',
  owner: `h1:${'0'.repeat(64)}`,
  enabled: true,
  ...over,
});
const report = (reason = 'Spam') => ({ subject: 'urn:civitai:comment/1', reason, at: 't' });
const run = (pipeSlug: string, reportKey: string, status = 'requested', over = {}) => ({
  pipe: `${P}${pipeSlug}`,
  report: `${R}${reportKey}`,
  recipe,
  status,
  at: 't',
  ...over,
});

type Store = Record<string, Record<string, unknown>>;
type FakeOpts = {
  /** The runs index fails. */
  incompleteRunIndex?: boolean;
  /** Run bodies come back short. */
  incompleteRunBodies?: boolean;
  /** What the runs index lists for a status, when it lags the bodies. */
  statusIndex?: Record<string, string[]>;
};

/** An in-memory recipe-runs app: indexes derived from the records unless overridden, bodies by URN. */
function fakeReader(store: Store, opts: FakeOpts = {}): RecipeRunsReader {
  return {
    async listIndex(index, { filter, dir, cap }) {
      if (index === 'runs' && opts.incompleteRunIndex) return { urns: [], complete: false };
      const status = filter?.status;
      if (index === 'runs' && status && opts.statusIndex?.[status])
        return { urns: opts.statusIndex[status], complete: true };
      const prefix = index === 'runs' ? RUN : R;
      let urns = Object.keys(store).filter((u) => u.startsWith(prefix));
      for (const [k, v] of Object.entries(filter ?? {}))
        urns = urns.filter((u) => store[u][k] === v);
      if (dir === 'desc') urns.reverse();
      return { urns: urns.slice(0, cap), complete: urns.length <= cap };
    },
    async getRecords(schema, urns) {
      const records = new Map(urns.filter((u) => store[u]).map((u) => [u, store[u]]));
      if (schema.includes('recipe-run@') && opts.incompleteRunBodies)
        return { records: new Map(), complete: false, pending: new Set<string>() };
      return { records, complete: records.size === urns.length, pending: new Set<string>() };
    },
  };
}

const written: RecipeRunsResult = { kind: 'written', urn: 'urn:x', record: {} };

function deps(store: Store, over: Partial<RecipeRunnerLoopDeps> = {}, opts: FakeOpts = {}) {
  const calls: RecipeRunsCall[] = [];
  const order: string[] = [];
  const answer = over.call;
  const d: RecipeRunnerLoopDeps = {
    reader: fakeReader(store, opts),
    pipeAuthorizations: { spam: 'auth_1' },
    authorizationUser: async () => 990000001,
    resolveRecipeWorkflow: async () => ({ body: { kind: 'customComfy' }, amount: 25 }),
    runnerAccessToken: async () => 'access',
    mint: vi.fn(async () => {
      order.push('mint');
      return { token: 'block-token', runId: 'run_ledger' };
    }),
    submit: vi.fn(async (): Promise<SubmitResult> => {
      order.push('submit');
      return { kind: 'attempt', state: 'submitted', workflowId: 'wf-1' };
    }),
    linkAttempt: vi.fn(async () => {
      order.push('link');
    }),
    latestAttempt: vi.fn(async () => null),
    mirrorFinal: vi.fn(async () => {
      order.push('mirror-final');
    }),
    ...over,
    call: vi.fn(async (c: RecipeRunsCall): Promise<RecipeRunsResult> => {
      calls.push(c);
      order.push(c.fn === 'run-update' ? `run-update:${c.input.status}` : c.fn);
      return answer ? answer(c) : written;
    }),
  };
  return { d, calls, order };
}

describe('runRecipeRunnerLoop: requesting runs', () => {
  it('requests a run for each new report of the pipe, keyed by pipe slug and report key', async () => {
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${R}r1`]: report(),
      [`${R}r2`]: report(),
      [`${RUN}x`]: run('spam', 'r1', 'settled'),
    };
    const { d, calls } = deps(store);
    expect(await runRecipeRunnerLoop(d)).toEqual({
      pipes: 1,
      requested: 1,
      submitted: 0,
      skipped: 0,
    });
    expect(calls).toEqual([
      {
        fn: 'run-request',
        input: {
          ref: 'spam:r2',
          pipe: `${P}spam`,
          report: `${R}r2`,
          callerUid: 990000001,
          ownerUid: 990000001,
        },
      },
    ]);
  });

  it('requests nothing while a run body is pending its key, since it may be the run of any report', async () => {
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${R}r1`]: report(),
      [`${RUN}x`]: run('spam', 'r1', 'settled'),
    };
    const base = fakeReader(store);
    const reader: RecipeRunsReader = {
      ...base,
      getRecords: async (schema, urns) =>
        schema.includes('recipe-run@')
          ? { records: new Map(), complete: true, pending: new Set(urns) }
          : base.getRecords(schema, urns),
    };
    const { d, calls } = deps(store, { reader });
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-request')).toEqual([]);
  });

  it('reaches a matching report behind more than a tick of reports of another reason', async () => {
    const store: Store = { [`${P}spam`]: pipe(), [`${R}old`]: report() };
    for (let i = 0; i < 12; i++) store[`${R}other${i}`] = report('Harassment');
    const { d, calls } = deps(store);
    await runRecipeRunnerLoop(d);
    expect(calls.map((c) => (c.fn === 'run-request' ? c.input.report : c.fn))).toEqual([`${R}old`]);
  });

  it('reads the reports and their bodies once per tick, however many pipes it serves', async () => {
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${P}scam`]: pipe({ reportType: 'Scam' }),
      [`${R}r1`]: report(),
      [`${R}r2`]: report('Scam'),
    };
    const { d, calls } = deps(store, { pipeAuthorizations: { spam: 'auth_1', scam: 'auth_2' } });
    const listIndex = vi.spyOn(d.reader, 'listIndex');
    const getRecords = vi.spyOn(d.reader, 'getRecords');
    await runRecipeRunnerLoop(d);
    expect(calls.map((c) => c.fn === 'run-request' && c.input.ref)).toEqual(['spam:r1', 'scam:r2']);
    expect(listIndex.mock.calls.filter(([index]) => index === 'reports')).toHaveLength(1);
    expect(getRecords.mock.calls.filter(([schema]) => schema.includes('recipe-report@'))).toEqual([
      [expect.any(String), [`${R}r2`, `${R}r1`]],
    ]);
  });

  it('reads no run bodies when the runs index fails', async () => {
    const store: Store = { [`${P}spam`]: pipe(), [`${R}r1`]: report() };
    const { d } = deps(store, {}, { incompleteRunIndex: true });
    const getRecords = vi.spyOn(d.reader, 'getRecords');
    await runRecipeRunnerLoop(d);
    expect(getRecords.mock.calls.filter(([schema]) => schema.includes('recipe-run@'))).toEqual([]);
  });

  it.each([
    ['the runs index fails', { incompleteRunIndex: true }],
    ['the run bodies come back short', { incompleteRunBodies: true }],
  ])('requests nothing when %s', async (_name, opts) => {
    const store: Store = { [`${P}spam`]: pipe(), [`${R}r1`]: report() };
    const { d, calls } = deps(store, {}, opts);
    await runRecipeRunnerLoop(d);
    expect(calls).toEqual([]);
  });

  it('stops requesting for a pipe the platform says is disabled', async () => {
    const store: Store = { [`${P}spam`]: pipe(), [`${R}r1`]: report(), [`${R}r2`]: report() };
    const { d, calls } = deps(store, {
      call: async () => ({ kind: 'conflict', status: 409, code: 'pipe_disabled' }),
    });
    expect((await runRecipeRunnerLoop(d)).requested).toBe(0);
    expect(calls).toHaveLength(1);
  });

  it('goes on to the next report after a ref_taken conflict', async () => {
    const store: Store = { [`${P}spam`]: pipe(), [`${R}r1`]: report(), [`${R}r2`]: report() };
    const { d, calls } = deps(store, {
      call: async (c) =>
        c.fn === 'run-request' && c.input.report === `${R}r2`
          ? { kind: 'conflict', status: 409, code: 'ref_taken' }
          : written,
    });
    expect((await runRecipeRunnerLoop(d)).requested).toBe(1);
    expect(calls).toHaveLength(2);
  });
});

describe('runRecipeRunnerLoop: a pipe with more runs than one read takes', () => {
  it('still requests new reports when the runs read stops at its window', async () => {
    const store: Store = { [`${P}spam`]: pipe() };
    // One run past the window, so the read is cut short (incomplete) at exactly the window.
    for (let i = 0; i <= 1000; i++) {
      store[`${R}old${i}`] = report();
      store[`${RUN}old${i}`] = run('spam', `old${i}`, 'settled');
    }
    store[`${R}new`] = report();
    const { d, calls } = deps(store);
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-request').map((c) => c.input.report)).toEqual([
      `${R}new`,
    ]);
  });
});

// Shadow only (design: portable-data platform-wire § 7, pipe.mode). Whatever the env map lists, a pipe that is not enabled and in shadow
// mode, or that cannot be run as configured, gets no run requested and none submitted.
describe('runRecipeRunnerLoop: only served shadow pipes', () => {
  it.each([
    ['a live pipe', pipe({ mode: 'live' }), {}],
    ['a disabled pipe', pipe({ enabled: false }), {}],
    ['a pipe whose recipe is not pinned', pipe({ recipe: { ...recipe, digest: 'latest' } }), {}],
    ['a pipe whose authorization is not usable', pipe(), { authorizationUser: async () => null }],
  ])('neither requests nor submits for %s', async (_name, pipeRecord, over) => {
    const store: Store = {
      [`${P}spam`]: pipeRecord,
      [`${R}r1`]: report(),
      [`${RUN}a`]: run('spam', 'r0'),
    };
    const { d, calls } = deps(store, over);
    expect((await runRecipeRunnerLoop(d)).pipes).toBe(0);
    expect(calls).toEqual([]);
    expect(d.mint).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
  });

  it('submits a served run queued behind more requested runs of unserved pipes than one tick takes', async () => {
    const store: Store = { [`${P}spam`]: pipe() };
    for (let i = 0; i < 12; i++) store[`${RUN}o${i}`] = run('other', `o${i}`);
    store[`${RUN}z`] = run('spam', 'r0');
    const { d } = deps(store);
    expect(await runRecipeRunnerLoop(d)).toMatchObject({ submitted: 1 });
    expect(d.mint).toHaveBeenCalledTimes(1);
  });

  it('submits nothing for a run naming a recipe other than the one its pipe pins', async () => {
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${R}r0`]: report(),
      [`${RUN}a`]: run('spam', 'r0', 'requested', {
        recipe: { ...recipe, digest: 'sha256:other99' },
      }),
    };
    const { d, calls } = deps(store);
    await runRecipeRunnerLoop(d);
    expect(d.mint).not.toHaveBeenCalled();
    // Closed, so it does not hold its place at the head of the pipe's queue.
    expect(calls).toEqual([
      { fn: 'run-update', input: { run: `${RUN}a`, status: 'failed', error: 'recipe_not_pinned' } },
    ]);
  });
});

describe('runRecipeRunnerLoop: picking up', () => {
  it('takes the oldest requested runs first, ten per tick', async () => {
    const store: Store = { [`${P}spam`]: pipe() };
    const urns = Array.from({ length: 12 }, (_, i) => `${RUN}q${String(i).padStart(2, '0')}`);
    for (const u of urns) store[u] = run('spam', `k${u}`);
    const { d } = deps(store);
    await runRecipeRunnerLoop(d);
    expect(vi.mocked(d.mint).mock.calls.map(([, r]) => r.runKey)).toEqual(
      urns.slice(0, 10).map(runKeyFor)
    );
  });

  it('submits ten in all across pipes, and a pipe whose runs stay requested cannot starve the next', async () => {
    const store: Store = { [`${P}spam`]: pipe(), [`${P}scam`]: pipe({ reportType: 'Scam' }) };
    for (let i = 0; i < 12; i++)
      store[`${RUN}s${String(i).padStart(2, '0')}`] = run('spam', `s${i}`);
    for (let i = 0; i < 8; i++) store[`${RUN}c${i}`] = run('scam', `c${i}`);
    const minted: string[] = [];
    const { d } = deps(store, {
      pipeAuthorizations: { spam: 'auth_1', scam: 'auth_2' },
      // The first pipe's authorization is refused, so every one of its runs stays requested.
      mint: vi.fn(async (_token: string, r: { authorizationId: string; runKey: string }) => {
        if (r.authorizationId === 'auth_1') return null;
        minted.push(r.runKey);
        return { token: 'block-token', runId: `ledger_${r.runKey}` };
      }),
    });
    expect(await runRecipeRunnerLoop(d)).toMatchObject({ submitted: 8 });
    expect(minted).toHaveLength(8);

    const both = deps(store, { pipeAuthorizations: { spam: 'auth_1', scam: 'auth_2' } });
    expect(await runRecipeRunnerLoop(both.d)).toMatchObject({ submitted: 10 });

    // A submit that makes no attempt (an orchestrator timing out) still spends the budget.
    const failing = deps(store, {
      pipeAuthorizations: { spam: 'auth_1', scam: 'auth_2' },
      submit: vi.fn(async (): Promise<SubmitResult> => ({ kind: 'ambiguous' })),
    });
    expect(await runRecipeRunnerLoop(failing.d)).toMatchObject({ submitted: 0, skipped: 10 });
    expect(failing.d.submit).toHaveBeenCalledTimes(10);
  });

  it.each([
    // Incomplete even though it carries the (unchanged) pipe: only `complete` may be trusted.
    [
      'incomplete',
      { records: new Map([[`${P}spam`, pipe()]]), complete: false, pending: new Set<string>() },
    ],
    ['missing the pipe', { records: new Map(), complete: true, pending: new Set<string>() }],
  ])('closes no run when the fresh pipe read is %s', async (_name, fresh) => {
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${RUN}a`]: run('spam', 'r0', 'requested', {
        recipe: { ...recipe, digest: 'sha256:other99' },
      }),
    };
    const base = fakeReader(store);
    let pipeReads = 0;
    const reader: RecipeRunsReader = {
      ...base,
      getRecords: async (schema, urns) =>
        schema.includes('recipe-pipe@') && pipeReads++ > 0 ? fresh : base.getRecords(schema, urns),
    };
    const { d, calls } = deps(store, { reader });
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-update')).toEqual([]);
    expect(d.mint).not.toHaveBeenCalled();
  });

  it('leaves a run requested when the pipe was re-pinned to its recipe during the tick', async () => {
    const pinned = { ...recipe, digest: 'sha256:newpin01' };
    const store: Store = {
      [`${P}spam`]: pipe(),
      [`${RUN}a`]: run('spam', 'r0', 'requested', { recipe: pinned }),
    };
    const base = fakeReader(store);
    let pipeReads = 0;
    const reader: RecipeRunsReader = {
      ...base,
      // The tick's first pipe read is from before the re-pin; any later read sees it.
      getRecords: async (schema, urns) =>
        schema.includes('recipe-pipe@') && pipeReads++ > 0
          ? {
              records: new Map([[`${P}spam`, pipe({ recipe: pinned })]]),
              complete: true,
              pending: new Set<string>(),
            }
          : base.getRecords(schema, urns),
    };
    const { d, calls } = deps(store, { reader });
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-update')).toEqual([]);
    expect(d.mint).not.toHaveBeenCalled();
  });
});

describe('runRecipeRunnerLoop: submitting a requested run', () => {
  const store = (): Store => ({
    [`${P}spam`]: pipe(),
    [`${R}r0`]: report(),
    [`${RUN}a`]: run('spam', 'r0'),
  });

  it('mints, claims the run, submits, links the attempt and mirrors its state, in that order', async () => {
    const { d, calls, order } = deps(store());
    expect((await runRecipeRunnerLoop(d)).submitted).toBe(1);
    expect(order).toEqual([
      'mint',
      'run-update:submitting',
      'submit',
      'link',
      'run-update:submitted',
    ]);
    expect(d.mint).toHaveBeenCalledWith('access', {
      authorizationId: 'auth_1',
      runKey: runKeyFor(`${RUN}a`),
      amount: 25,
    });
    expect(d.linkAttempt).toHaveBeenCalledWith('run_ledger', `${RUN}a`);
    expect(calls.at(-1)).toEqual({
      fn: 'run-update',
      input: { run: `${RUN}a`, status: 'submitted', workflowId: 'wf-1' },
    });
  });

  it.each([
    ['no workflow for the recipe', { resolveRecipeWorkflow: async () => null }],
    ['no runner access token', { runnerAccessToken: async () => null }],
    ['a refused mint', { mint: vi.fn(async () => null) }],
  ])('touches nothing with %s, so the run stays requested', async (_name, over) => {
    const { d, calls } = deps(store(), over);
    await runRecipeRunnerLoop(d);
    expect(calls).toEqual([]);
    expect(d.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['another writer moved it', { kind: 'conflict', status: 409, code: 'run_final' }],
    ['another tick already claimed it', { kind: 'unchanged', urn: 'u', record: {} }],
  ] as [string, RecipeRunsResult][])('never submits a run when %s', async (_name, reply) => {
    const { d } = deps(store(), { call: async (c) => (c.fn === 'run-update' ? reply : written) });
    await runRecipeRunnerLoop(d);
    expect(d.submit).not.toHaveBeenCalled();
  });

  it('submits nothing for a run the index still lists as requested but whose body moved on', async () => {
    const s = store();
    s[`${RUN}a`] = run('spam', 'r0', 'submitting');
    const { d } = deps(s, {}, { statusIndex: { requested: [`${RUN}a`] } });
    await runRecipeRunnerLoop(d);
    expect(d.mint).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'ambiguous' } as SubmitResult, { run: `${RUN}a`, status: 'unknown' }, true],
    [
      { kind: 'refused', status: 403 } as SubmitResult,
      { run: `${RUN}a`, status: 'failed', error: 'submit_refused_403' },
      false,
    ],
    [
      { kind: 'attempt', state: 'refunded', workflowId: null } as SubmitResult,
      { run: `${RUN}a`, status: 'refunded' },
      true,
    ],
  ])(
    'mirrors a %o submit as %o, linking the attempt only if one may exist',
    async (result, input, linked) => {
      const { d, calls } = deps(store(), { submit: async () => result });
      await runRecipeRunnerLoop(d);
      expect(calls.at(-1)).toEqual({ fn: 'run-update', input });
      if (linked) expect(d.linkAttempt).toHaveBeenCalledWith('run_ledger', `${RUN}a`);
      else expect(d.linkAttempt).not.toHaveBeenCalled();
    }
  );

  it('still mirrors the submit when the link write fails', async () => {
    const { d, order } = deps(store(), {
      linkAttempt: async () => {
        throw new Error('column "pd_run_urn" does not exist');
      },
    });
    await runRecipeRunnerLoop(d);
    expect(order.at(-1)).toBe('run-update:submitted');
  });
});

describe('runRecipeRunnerLoop: runs in flight', () => {
  const ledgerId = standingRunId('auth_1', runKeyFor(`${RUN}u`));

  it.each(['submitting', 'unknown', 'submitted'])(
    'links a %s run, with the ledger run id the mint derives',
    async (status) => {
      const s: Store = { [`${P}spam`]: pipe(), [`${RUN}u`]: run('spam', 'r0', status) };
      const { d } = deps(s);
      await runRecipeRunnerLoop(d);
      expect(d.linkAttempt).toHaveBeenCalledWith(ledgerId, `${RUN}u`);
    }
  );

  it('leaves a run of a pipe it does not serve alone', async () => {
    const s: Store = { [`${P}spam`]: pipe(), [`${RUN}u`]: run('other', 'r0', 'unknown') };
    const { d } = deps(s);
    await runRecipeRunnerLoop(d);
    expect(d.linkAttempt).not.toHaveBeenCalled();
    expect(d.latestAttempt).not.toHaveBeenCalled();
  });

  it('mirrors an attempt the ledger already holds final, which the reconciler missed', async () => {
    const s: Store = { [`${P}spam`]: pipe(), [`${RUN}u`]: run('spam', 'r0', 'submitted') };
    const { d, order } = deps(s, {
      latestAttempt: vi.fn(async () => ({
        attemptId: 'rat_1',
        state: 'settled' as const,
        workflowId: 'wf-1',
      })),
    });
    await runRecipeRunnerLoop(d);
    expect(d.latestAttempt).toHaveBeenCalledWith(ledgerId);
    expect(d.mirrorFinal).toHaveBeenCalledWith('rat_1', 'settled', 'wf-1');
    expect(order.indexOf('link')).toBeLessThan(order.indexOf('mirror-final'));
  });

  // Known limit: past the newest 50 per pipe and status, older in-flight runs wait until newer ones settle.
  it.each(['submitting', 'unknown', 'submitted'])(
    'scans each served pipe newest first for %s runs, so other pipes and older runs cannot crowd it out',
    async (status) => {
      const store: Store = { [`${P}spam`]: pipe() };
      const own = Array.from({ length: 52 }, (_, i) => `${RUN}u${String(i).padStart(2, '0')}`);
      for (const u of own) store[u] = run('spam', `k${u}`, status);
      for (let i = 0; i < 60; i++) store[`${RUN}w${i}`] = run('other', `w${i}`, status);
      const { d } = deps(store);
      await runRecipeRunnerLoop(d);
      const linked = vi.mocked(d.linkAttempt).mock.calls.map(([, urn]) => urn);
      expect(linked).toContain(own[51]);
      expect(linked).not.toContain(own[0]);
      expect(linked).toHaveLength(50);
    }
  );

  it('mirrors nothing while the attempt is not final, or cannot be read', async () => {
    const s: Store = { [`${P}spam`]: pipe(), [`${RUN}u`]: run('spam', 'r0', 'submitted') };
    const { d } = deps(s);
    await runRecipeRunnerLoop(d);
    const failing = deps(s, {
      latestAttempt: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await expect(runRecipeRunnerLoop(failing.d)).resolves.toBeDefined();
    expect(d.mirrorFinal).not.toHaveBeenCalled();
    expect(failing.d.mirrorFinal).not.toHaveBeenCalled();
  });
});

describe('runRecipeRunnerLoop: a run stuck in submitting', () => {
  const T0 = Date.parse('2026-12-03T00:00:00Z');
  const at = (ms: number) => new Date(ms).toISOString();
  const ledgerId = standingRunId('auth_1', runKeyFor(`${RUN}a`));

  /** The platform's side of run-update: it moves the stored run and stamps updatedAt, as run-update@1 does. */
  const applying = (s: Store, clock: { now: number }) => async (c: RecipeRunsCall) => {
    if (c.fn === 'run-update') {
      const prev = s[c.input.run];
      if (['settled', 'failed', 'refunded'].includes(String(prev.status)))
        return { kind: 'conflict', status: 409, code: 'run_final' } as RecipeRunsResult;
      s[c.input.run] = { ...prev, ...c.input, updatedAt: at(clock.now) };
    }
    return written;
  };

  it('fails a run whose tick died between the claim and the submit, once the claim times out', async () => {
    const s: Store = { [`${P}spam`]: pipe(), [`${R}r0`]: report(), [`${RUN}a`]: run('spam', 'r0') };
    const clock = { now: T0 };
    const crashing = deps(s, {
      call: applying(s, clock),
      submit: vi.fn(async (): Promise<SubmitResult> => {
        throw new Error('pod killed');
      }),
    });
    await expect(runRecipeRunnerLoop(crashing.d)).rejects.toThrow('pod killed');
    expect(s[`${RUN}a`].status).toBe('submitting');

    // The ledger holds no attempt: the submit never reached it.
    const tick = (now: number) => {
      clock.now = now;
      return deps(s, { call: applying(s, clock), now: () => now });
    };
    const early = tick(T0 + STUCK_SUBMITTING_MS - 60_000);
    await runRecipeRunnerLoop(early.d);
    expect(early.d.latestAttempt).toHaveBeenCalledWith(ledgerId);
    expect(s[`${RUN}a`].status).toBe('submitting');

    const late = tick(T0 + STUCK_SUBMITTING_MS + 60_000);
    await runRecipeRunnerLoop(late.d);
    expect(s[`${RUN}a`]).toMatchObject({ status: 'failed', error: 'submit_not_reached' });
    // Never resubmitted: the run cannot go back to requested.
    expect(late.d.submit).not.toHaveBeenCalled();
  });

  it.each([
    ['submitted', 'wf-9', { status: 'submitted', workflowId: 'wf-9' }],
    ['reserved', null, { status: 'unknown' }],
    ['submitting', null, { status: 'unknown' }],
    ['unknown', null, { status: 'unknown' }],
  ] as const)(
    'gives it the state of a %s attempt, however recent the claim',
    async (state, workflowId, want) => {
      const s: Store = {
        [`${P}spam`]: pipe(),
        [`${RUN}a`]: run('spam', 'r0', 'submitting', { updatedAt: at(T0) }),
      };
      const { d, calls } = deps(s, {
        now: () => T0,
        latestAttempt: vi.fn(async () => ({ attemptId: 'rat_1', state, workflowId })),
      });
      await runRecipeRunnerLoop(d);
      expect(calls).toContainEqual({ fn: 'run-update', input: { run: `${RUN}a`, ...want } });
      expect(d.mirrorFinal).not.toHaveBeenCalled();
    }
  );

  it('mirrors a final attempt through the final mirror, not a bare state', async () => {
    const s: Store = {
      [`${P}spam`]: pipe(),
      [`${RUN}a`]: run('spam', 'r0', 'submitting', { updatedAt: at(T0) }),
    };
    const { d, calls } = deps(s, {
      now: () => T0 + 2 * STUCK_SUBMITTING_MS,
      latestAttempt: vi.fn(async () => ({
        attemptId: 'rat_1',
        state: 'refunded' as const,
        workflowId: null,
      })),
    });
    await runRecipeRunnerLoop(d);
    expect(d.mirrorFinal).toHaveBeenCalledWith('rat_1', 'refunded', null);
    expect(calls.filter((c) => c.fn === 'run-update')).toEqual([]);
  });

  it.each([
    ['an unknown run with no attempt', run('spam', 'r0', 'unknown', { updatedAt: 't' })],
    ['a submitting run with no claim time', run('spam', 'r0', 'submitting')],
  ])('leaves %s alone', async (_name, body) => {
    const s: Store = { [`${P}spam`]: pipe(), [`${RUN}a`]: body };
    const { d, calls } = deps(s, { now: () => T0 + 10 * STUCK_SUBMITTING_MS });
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-update')).toEqual([]);
  });

  it('fails nothing when the ledger cannot be read', async () => {
    const s: Store = {
      [`${P}spam`]: pipe(),
      [`${RUN}a`]: run('spam', 'r0', 'submitting', { updatedAt: at(T0) }),
    };
    const { d, calls } = deps(s, {
      now: () => T0 + 10 * STUCK_SUBMITTING_MS,
      latestAttempt: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await runRecipeRunnerLoop(d);
    expect(calls.filter((c) => c.fn === 'run-update')).toEqual([]);
  });
});

describe('runKeyFor', () => {
  it('gives one recipe-run one key, which the runner mint accepts', () => {
    const urn = `${RUN}h1_abc.def@2`;
    expect(runKeyFor(urn)).toBe(runKeyFor(urn));
    expect(runKeyFor(urn)).not.toBe(runKeyFor(`${urn}x`));
    const parsed = runnerRequestSchema.safeParse({
      runner: { authorizationId: 'auth_1', runKey: runKeyFor(urn), amount: 1 },
    });
    expect(parsed.success).toBe(true);
    // The URN itself is what the mint would refuse.
    expect(
      runnerRequestSchema.safeParse({ runner: { authorizationId: 'a', runKey: urn, amount: 1 } })
        .success
    ).toBe(false);
  });
});

describe('pipeAuthorizationsFromEnv', () => {
  it('reads a JSON object of slug to authorization id', () => {
    expect(pipeAuthorizationsFromEnv('{"spam":"auth_1"}')).toEqual({ spam: 'auth_1' });
  });
  it.each([['not json'], ['null'], ['["spam"]'], ['{"Spam":"auth_1"}']])(
    'serves no pipe for %s, rather than failing',
    (raw) => {
      expect(pipeAuthorizationsFromEnv(raw)).toEqual({});
    }
  );
});

describe('verdictFromOutput', () => {
  const good = { outcome: 'hidden', priority: 'high', evidence: ['link.shortener', 'dup'] };

  it('keeps severeClass and drops repeated evidence codes', () => {
    expect(
      verdictFromOutput({ ...good, evidence: ['a.b', 'a.b', 'c'], severeClass: true })
    ).toEqual({
      ...good,
      evidence: ['a.b', 'c'],
      severeClass: true,
    });
  });

  it('reads a verdict and drops everything else in the output', () => {
    expect(verdictFromOutput({ ...good, reason: 'free text', score: 0.9 })).toEqual({
      ...good,
      severeClass: false,
    });
  });

  it.each([
    ['free text evidence', { ...good, evidence: ['Looks like spam'] }],
    ['more than 16 codes', { ...good, evidence: Array.from({ length: 17 }, (_, i) => `c${i}`) }],
    ['an unknown outcome', { ...good, outcome: 'banned' }],
    ['an unknown priority', { ...good, priority: 'urgent' }],
    ['a non-boolean severeClass', { ...good, severeClass: 'yes' }],
    ['no output', undefined],
  ])('refuses %s', (_name, output) => {
    expect(verdictFromOutput(output)).toBeNull();
  });
});

describe('mirrorFinalAttempt', () => {
  const urn = `${RUN}a`;
  const verdict = { outcome: 'visible', priority: 'low' };
  const workflow = (output: unknown) =>
    ({
      id: 'wf-1',
      startedAt: '2026-12-02T10:00:00.000Z',
      completedAt: '2026-12-02T10:00:02.500Z',
      // The verdict is the last step's: an earlier step's output is not read.
      steps: [{ output: { outcome: 'removed', priority: 'high' } }, { output }],
    } as unknown as Workflow);
  const setup = (
    attempt: { urn: string | null; charged: number | null } | null,
    opts: {
      on?: boolean;
      shadow?: ShadowCheck | (() => ShadowCheck);
      reply?: (c: RecipeRunsCall) => RecipeRunsResult;
    } = {}
  ) => {
    const calls: RecipeRunsCall[] = [];
    const deps = {
      readAttempt: async () => attempt,
      call: async (c: RecipeRunsCall): Promise<RecipeRunsResult> => {
        calls.push(c);
        return opts.reply ? opts.reply(c) : written;
      },
      on: async () => opts.on ?? true,
      stillShadow: async (): Promise<ShadowCheck> =>
        typeof opts.shadow === 'function' ? opts.shadow() : opts.shadow ?? 'shadow',
    };
    return { calls, deps };
  };

  it('mirrors a settled attempt, then posts its verdict', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    await mirrorFinalAttempt('att', 'settled', workflow(verdict), deps);
    expect(calls).toEqual([
      {
        fn: 'run-update',
        input: { run: urn, status: 'settled', workflowId: 'wf-1', buzz: 12, durationMs: 2500 },
      },
      {
        fn: 'verdict-post',
        input: { run: urn, outcome: 'visible', priority: 'low', evidence: [], severeClass: false },
      },
    ]);
  });

  it.each(['failed', 'refunded'] as const)(
    'posts no verdict for a %s attempt, even with a verdict in its output',
    async (state) => {
      const { calls, deps } = setup({ urn, charged: 3 });
      await mirrorFinalAttempt('att', state, workflow(verdict), deps);
      expect(calls.map((c) => c.fn)).toEqual(['run-update']);
    }
  );

  it.each([
    ['the output is not a verdict', workflow({ text: 'spam' }), {}],
    [
      'the pipe is no longer served in shadow',
      workflow(verdict),
      { shadow: 'not_shadow' as const },
    ],
    [
      'the platform holds another final state',
      workflow(verdict),
      { reply: () => ({ kind: 'conflict', status: 409, code: 'run_final' } as RecipeRunsResult) },
    ],
  ])('posts no verdict when %s', async (_name, wf, opts) => {
    const { calls, deps } = setup({ urn, charged: 3 }, opts);
    await mirrorFinalAttempt('att', 'settled', wf, deps);
    expect(calls.map((c) => c.fn)).toEqual(['run-update']);
  });

  it('writes nothing for a settled attempt whose pipe cannot be read, and a later pass posts its verdict', async () => {
    let shadow: ShadowCheck = 'unread';
    const { calls, deps } = setup({ urn, charged: 12 }, { shadow: () => shadow });
    await mirrorFinalAttempt('att', 'settled', workflow(verdict), deps);
    // Mirrored final, the run would leave the in-flight scan and its verdict would be lost.
    expect(calls).toEqual([]);
    shadow = 'shadow';
    await mirrorFinalAttempt('att', 'settled', workflow(verdict), deps);
    expect(calls.map((c) => c.fn)).toEqual(['run-update', 'verdict-post']);
  });

  it.each(['failed', 'refunded'] as const)(
    'mirrors a %s attempt without reading the pipe: it has no verdict',
    async (state) => {
      const { calls, deps } = setup({ urn, charged: 3 }, { shadow: 'unread' });
      await mirrorFinalAttempt('att', state, workflow(verdict), deps);
      expect(calls.map((c) => c.fn)).toEqual(['run-update']);
    }
  );

  it.each([
    ['the flag is off', { urn, charged: 1 }, { on: false }],
    ['the attempt has no recipe-run', { urn: null, charged: 1 }, {}],
  ])('writes nothing when %s', async (_name, attempt, opts) => {
    const { calls, deps } = setup(attempt, opts);
    await mirrorFinalAttempt('att', 'settled', workflow(verdict), deps);
    expect(calls).toEqual([]);
  });

  it('mirrors a null charge as 0 Buzz and leaves out a duration it cannot compute', async () => {
    const { calls, deps } = setup({ urn, charged: null });
    const wf = { ...workflow(verdict), completedAt: '2026-12-02T09:00:00.000Z' } as Workflow;
    await mirrorFinalAttempt('att', 'failed', wf, deps);
    expect(calls).toEqual([
      { fn: 'run-update', input: { run: urn, status: 'failed', workflowId: 'wf-1', buzz: 0 } },
    ]);
  });

  it('writes nothing for an attempt that is not final', async () => {
    const { calls, deps } = setup({ urn, charged: 1 });
    await mirrorFinalAttempt('att', 'submitted', workflow(verdict), deps);
    expect(calls).toEqual([]);
  });

  it('leaves a settled attempt whose workflow cannot be read for the next pass, which posts its verdict', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    const fetchWorkflow = vi
      .fn<(id: string) => Promise<Workflow>>()
      .mockRejectedValueOnce(new Error('orchestrator 503'))
      .mockResolvedValueOnce(workflow(verdict));
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', { fetchWorkflow, mirror: deps });
    expect(calls).toEqual([]);
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', { fetchWorkflow, mirror: deps });
    expect(calls.map((c) => c.fn)).toEqual(['run-update', 'verdict-post']);
  });

  // A two-tick NOT_FOUND: the first only marks when it was seen; a later tick, a tick interval on,
  // that still reads NOT_FOUND mirrors it as gone.
  const goneMarker = () => {
    const seen = new Map<string, number>();
    return async (id: string, now: number) => {
      if (!seen.has(id)) seen.set(id, now);
      return seen.get(id)!;
    };
  };

  it('mirrors a settled attempt whose workflow is gone only after a second NOT_FOUND a tick later', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    const fetchWorkflow = vi.fn(async (): Promise<Workflow | null> => null);
    const noteGone = goneMarker();
    let now = 1_000_000;
    const pass = () =>
      mirrorFinalFromLedger('att', 'settled', 'wf-1', {
        fetchWorkflow,
        mirror: deps,
        noteGone,
        now: () => now,
      });
    await pass();
    expect(calls).toEqual([]);
    now += GONE_CONFIRM_MS - 1;
    await pass();
    expect(calls).toEqual([]);
    now += 1;
    await pass();
    expect(calls.map((c) => c.fn)).toEqual(['run-update']);
    expect(calls[0].input).toMatchObject({ run: urn, status: 'settled', workflowId: 'wf-1' });
  });

  it('posts the verdict when the workflow is back on the tick after a NOT_FOUND', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    const fetchWorkflow = vi
      .fn<(id: string) => Promise<Workflow | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(workflow(verdict));
    const opts = { fetchWorkflow, mirror: deps, noteGone: goneMarker(), now: () => 0 };
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', opts);
    expect(calls).toEqual([]);
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', opts);
    expect(calls.map((c) => c.fn)).toEqual(['run-update', 'verdict-post']);
  });

  it('starts the NOT_FOUND wait over once the workflow has been read again', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    const seen = new Map<string, number>();
    const noteGone = async (id: string, at: number) => {
      if (!seen.has(id)) seen.set(id, at);
      return seen.get(id)!;
    };
    const clearGone = async (id: string) => void seen.delete(id);
    const fetchWorkflow = vi
      .fn<(id: string) => Promise<Workflow | null>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(workflow(verdict))
      .mockResolvedValueOnce(null);
    let now = 0;
    const opts = { fetchWorkflow, mirror: deps, noteGone, clearGone, now: () => now };
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', opts);
    now += 1;
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', opts);
    const afterFound = calls.length;
    // A miss a tick after the first one, but the first was answered by a read in between.
    now += GONE_CONFIRM_MS;
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', opts);
    expect(calls.length).toBe(afterFound);
  });

  it('survives a marker clear that rejects, and still posts the verdict', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    const clearGone = vi.fn(async () => {
      throw new Error('redis down');
    });
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', {
      fetchWorkflow: async () => workflow(verdict),
      mirror: deps,
      clearGone,
    });
    // An unhandled rejection from the clear would fail this run.
    await new Promise((r) => setTimeout(r, 0));
    expect(clearGone).toHaveBeenCalledWith('att');
    expect(calls.map((c) => c.fn)).toEqual(['run-update', 'verdict-post']);
  });

  it('mirrors nothing on a NOT_FOUND when the marker cannot be read', async () => {
    const { calls, deps } = setup({ urn, charged: 12 });
    await mirrorFinalFromLedger('att', 'settled', 'wf-1', {
      fetchWorkflow: async () => null,
      mirror: deps,
      noteGone: async () => null,
      now: () => 10 * GONE_CONFIRM_MS,
    });
    expect(calls).toEqual([]);
  });

  it.each(['failed', 'refunded'] as const)(
    'still mirrors a %s attempt whose workflow cannot be read: it has no verdict to lose',
    async (state) => {
      const { calls, deps } = setup({ urn, charged: 3 });
      const fetchWorkflow = vi.fn(async (): Promise<Workflow> => {
        throw new Error('orchestrator 503');
      });
      await mirrorFinalFromLedger('att', state, 'wf-1', { fetchWorkflow, mirror: deps });
      expect(calls).toEqual([
        { fn: 'run-update', input: { run: urn, status: state, workflowId: 'wf-1', buzz: 3 } },
      ]);
    }
  );

  it('never throws, so a failed mirror cannot fail the settle', async () => {
    await expect(
      mirrorFinalAttempt('att', 'settled', workflow(null), {
        readAttempt: async () => {
          throw new Error('column "pd_run_urn" does not exist');
        },
        on: async () => true,
      })
    ).resolves.toBeUndefined();
  });
});

describe('stillShadow', () => {
  const runUrn = `${RUN}a`;
  const auths = { spam: 'auth_1' };

  it.each([
    ['in shadow', {}, auths, 'shadow'],
    ['live', { mode: 'live' }, auths, 'not_shadow'],
    ['disabled', { enabled: false }, auths, 'not_shadow'],
    ['unlisted', {}, { scam: 'auth_2' }, 'not_shadow'],
  ] as const)('is %s', async (_name, over, authorizations, expected) => {
    const store: Store = { [`${P}spam`]: pipe(over), [runUrn]: run('spam', 'r0', 'settled') };
    expect(await stillShadow(runUrn, fakeReader(store), authorizations)).toBe(expected);
  });

  it('is unread, never a no, when the read does not return the pipe', async () => {
    const store: Store = { [runUrn]: run('spam', 'r0', 'settled') };
    expect(await stillShadow(runUrn, fakeReader(store), auths)).toBe('unread');
  });

  it('is unread, never a no, when the read does not return the run', async () => {
    const store: Store = { [`${P}spam`]: pipe() };
    expect(await stillShadow(runUrn, fakeReader(store), auths)).toBe('unread');
  });
});

describe('noteWorkflowGone', () => {
  it('keeps the first NOT_FOUND time, answers null when Redis is down, and starts over once cleared', async () => {
    installFakeCacheRedis();
    expect(await noteWorkflowGone('a1', 100)).toBe(100);
    expect(await noteWorkflowGone('a1', 500)).toBe(100);
    redisMock.redis.set.mockRejectedValueOnce(new Error('redis down'));
    expect(await noteWorkflowGone('a1', 900)).toBeNull();
    await clearWorkflowGone('a1');
    expect(await noteWorkflowGone('a1', 1_000)).toBe(1_000);
  });

  it('lets a marker lapse after 30 minutes, so a stale one cannot confirm a later NOT_FOUND', async () => {
    vi.useFakeTimers();
    try {
      installFakeCacheRedis();
      expect(await noteWorkflowGone('a2', 100)).toBe(100);
      vi.advanceTimersByTime(29 * 60_000);
      expect(await noteWorkflowGone('a2', 200)).toBe(100);
      vi.advanceTimersByTime(2 * 60_000);
      expect(await noteWorkflowGone('a2', 300)).toBe(300);
    } finally {
      vi.useRealTimers();
    }
  });
});
