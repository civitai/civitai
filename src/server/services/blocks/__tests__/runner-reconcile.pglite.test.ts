import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import {
  reconcileRunnerAttempts,
  RUNNER_ATTEMPT_STALE_MS,
  sweepRunnerAttempts,
  type RunnerReconcileDeps,
} from '~/server/services/blocks/runner-reconcile.service';
import {
  latestAttempt,
  linkAttempt,
  readAttemptLink,
} from '~/server/services/blocks/recipe-runner-loop.service';

/**
 * The runner ledger jobs over the real migrations: the reconciler settles a terminal workflow from
 * the attempt row and moves its Redis legs once, however many reconcilers race on it; the sweeper
 * releases stalled attempts and never refunds one that may have been sent. Ids are invented.
 */

const MIGRATIONS = [
  '20271204120000_recipe_runner_ledger',
  '20271205120000_recipe_runner_reservation',
  '20271231230000_recipe_runner_pd_run_urn',
].map((m) =>
  join(process.cwd(), `packages/civitai-db-schema/prisma/migrations/${m}/migration.sql`)
);
const USER = 990000401;
const NOW = new Date('2026-11-26T12:00:00Z');
const LEGS = {
  buzzCapKey: 'system:blocks:buzz-cap:990000401:2026-11-26',
  consentBudgetKey: 'system:blocks:consent-budget:990000401:apb_r:2026-11-26',
  appSpendKey: 'system:blocks:app-spend:apb_r:2026-11-26',
  amount: 90,
};

let pg: PGlite;
const db = pgliteKysely(() => pg);

async function insertAttempt(over: {
  id: string;
  state: string;
  updatedAt?: Date;
  workflowId?: string | null;
  reservation?: object | null;
  pdRunUrn?: string | null;
}) {
  await pg.query(
    `INSERT INTO runner_run_attempts (attempt_id, run_id, attempt_no, user_id, runner_client_id,
       app_block_id, authorization_id, state, reserved_amount, workflow_id, external_id,
       updated_at, reservation, pd_run_urn)
     VALUES ($1, $1, 1, $2, 'rcl_r', 'apb_r', 'rra_r', $3, 90, $4, 'block:apb_r:' || $1, $5, $6, $7)`,
    [
      over.id,
      USER,
      over.state,
      over.workflowId === undefined ? `${USER}-wf-${over.id}` : over.workflowId,
      over.updatedAt ?? new Date(NOW.getTime() - 60_000),
      over.reservation === undefined ? JSON.stringify(LEGS) : over.reservation,
      over.pdRunUrn === undefined
        ? `urn:data.civitai.com:recipe-runs/runs/${over.id}`
        : over.pdRunUrn,
    ]
  );
}

const row = async (id: string) =>
  (
    await pg.query<{ state: string; charged_amount: number | null; settled_at: Date | null }>(
      `SELECT state, charged_amount, settled_at FROM runner_run_attempts WHERE attempt_id = $1`,
      [id]
    )
  ).rows[0];

function orchestrator(workflow: Record<string, unknown> | null) {
  const deps = {
    getWorkflow: vi.fn(async (id: string) => (workflow ? { id, ...workflow } : null)),
    cancelWorkflow: vi.fn(async (): Promise<number | undefined> => 200),
    markWorkflowStatus: vi.fn(async () => 1),
    reverseAuthorFee: vi.fn(async () => ({ reversed: false })),
  };
  return deps as typeof deps & RunnerReconcileDeps;
}

/** A pass after the 60s running backoff. */
const later = () => new Date(Date.now() + 120_000);

const done = (total: number, status = 'succeeded') => ({
  status,
  tags: ['app-block:app_r'],
  cost: { total },
});

beforeEach(async () => {
  vi.clearAllMocks();
  envMock.set({ ORCHESTRATOR_MODE: 'prod' });
  redisMock.redis.set.mockImplementation((async () => 'OK') as never);
  redisMock.redis.del.mockImplementation((async () => 1) as never);
  redisMock.sysRedis.decrBy.mockImplementation((async () => 0) as never);
  redisMock.sysRedis.incrBy.mockImplementation((async () => 0) as never);
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY);
    CREATE TABLE "OauthClient" (id text PRIMARY KEY);
    CREATE TABLE app_blocks (id text PRIMARY KEY, app_id text);
    CREATE TABLE "OauthConsent" (id serial PRIMARY KEY, "userId" int, "clientId" text);
    INSERT INTO "User" VALUES (${USER});
    INSERT INTO "OauthClient" VALUES ('rcl_r');
    INSERT INTO app_blocks VALUES ('apb_r', 'app_r');
  `);
  for (const m of MIGRATIONS) await pg.exec(readFileSync(m, 'utf8'));
  await pg.exec(`
    INSERT INTO runner_run_authorizations (id, user_id, runner_client_id, kind, run_id,
        recipe_version_hash, params_hash, max_amount_per_run, created_at, expires_at)
      VALUES ('rra_r', ${USER}, 'rcl_r', 'single', 'run_r', 'r', 'p', 100,
        '2026-11-26 00:00:00+00', '2026-11-26 20:00:00+00');
  `);
});

describe('reconcileRunnerAttempts', () => {
  it('settles a succeeded workflow from the row and refunds each leg down to the actual cost', async () => {
    await insertAttempt({ id: 'rat_a', state: 'submitted' });
    const counts = await reconcileRunnerAttempts(db, orchestrator(done(30)), NOW);
    expect(counts).toMatchObject({ settled: 1 });
    expect(await row('rat_a')).toMatchObject({ state: 'settled', charged_amount: 30 });
    expect((await row('rat_a')).settled_at).not.toBeNull();
    expect(redisMock.sysRedis.decrBy.mock.calls).toEqual([
      [LEGS.buzzCapKey, 60],
      [LEGS.appSpendKey, 60],
      [LEGS.consentBudgetKey, 60],
    ]);
  });

  it('a failed workflow that charged nothing is refunded, and its author fee reversed', async () => {
    await insertAttempt({ id: 'rat_f', state: 'submitted' });
    const deps = orchestrator(done(0, 'failed'));
    await reconcileRunnerAttempts(db, deps, NOW);
    expect(await row('rat_f')).toMatchObject({ state: 'refunded', charged_amount: 0 });
    expect(redisMock.sysRedis.decrBy).toHaveBeenCalledWith(LEGS.buzzCapKey, 90);
    expect(deps.reverseAuthorFee).toHaveBeenCalledWith(`${USER}-wf-rat_f`, 'failed');
    expect(deps.markWorkflowStatus).toHaveBeenCalledWith(`${USER}-wf-rat_f`, 'failed');
  });

  it('a failed workflow that charged is failed, not refunded, and its legs keep the charge', async () => {
    await insertAttempt({ id: 'rat_fc', state: 'submitted' });
    await reconcileRunnerAttempts(db, orchestrator(done(40, 'failed')), NOW);
    expect(await row('rat_fc')).toMatchObject({ state: 'failed', charged_amount: 40 });
    expect(redisMock.sysRedis.decrBy.mock.calls).toEqual([
      [LEGS.buzzCapKey, 50],
      [LEGS.appSpendKey, 50],
      [LEGS.consentBudgetKey, 50],
    ]);
  });

  it('a charge past the ceiling is adopted on every leg and alarmed as drift', async () => {
    await insertAttempt({ id: 'rat_o', state: 'submitted' });
    await reconcileRunnerAttempts(db, orchestrator(done(120)), NOW);
    expect(await row('rat_o')).toMatchObject({ state: 'settled', charged_amount: 120 });
    expect(redisMock.sysRedis.incrBy.mock.calls).toEqual([
      [LEGS.buzzCapKey, 30],
      [LEGS.appSpendKey, 30],
      [LEGS.consentBudgetKey, 30],
    ]);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'runner-charge-drift',
        payload: { attemptId: 'rat_o', runId: 'rat_o', ceiling: 90, charged: 120 },
      })
    );
  });

  it('two reconcilers racing on one attempt move the legs exactly once', async () => {
    await insertAttempt({ id: 'rat_r', state: 'submitted' });
    const deps = orchestrator(done(30));
    const results = await Promise.all([
      reconcileRunnerAttempts(db, deps, NOW),
      reconcileRunnerAttempts(db, deps, NOW),
    ]);
    expect(results.map((c) => c.settled).sort()).toEqual([0, 1]);
    expect(redisMock.sysRedis.decrBy).toHaveBeenCalledTimes(3); // each leg, once
    expect(await row('rat_r')).toMatchObject({ state: 'settled', charged_amount: 30 });
  });

  it('mirrors a settled attempt to its recipe-run once, however many reconcilers race on it', async () => {
    await insertAttempt({ id: 'rat_m', state: 'submitted' });
    const deps = { ...orchestrator(done(30)), mirrorFinal: vi.fn(async () => undefined) };
    await Promise.all([
      reconcileRunnerAttempts(db, deps, NOW),
      reconcileRunnerAttempts(db, deps, NOW),
    ]);
    // The control: both passes listed the attempt and read its workflow, so they did race.
    expect(deps.getWorkflow).toHaveBeenCalledTimes(2);
    expect(deps.mirrorFinal).toHaveBeenCalledTimes(1);
    expect(deps.mirrorFinal).toHaveBeenCalledWith(
      'rat_m',
      'settled',
      expect.objectContaining({ id: `${USER}-wf-rat_m` })
    );
  });

  it.each([
    ['failed', done(40, 'failed')],
    ['refunded', done(0, 'failed')],
  ])('mirrors a %s attempt with its own state, not settled', async (state, workflow) => {
    await insertAttempt({ id: 'rat_s', state: 'submitted' });
    const deps = { ...orchestrator(workflow), mirrorFinal: vi.fn(async () => undefined) };
    await reconcileRunnerAttempts(db, deps, NOW);
    expect(deps.mirrorFinal).toHaveBeenCalledWith('rat_s', state, expect.anything());
  });

  it.each([
    ['held', null],
    ['still running', done(10, 'processing')],
  ])('mirrors nothing for an attempt whose workflow is %s', async (_name, workflow) => {
    await insertAttempt({ id: 'rat_n', state: 'submitted' });
    const deps = { ...orchestrator(workflow), mirrorFinal: vi.fn(async () => undefined) };
    await reconcileRunnerAttempts(db, deps, NOW);
    expect(deps.mirrorFinal).not.toHaveBeenCalled();
  });

  it('settles an attempt with no recipe-run without calling the mirror', async () => {
    await insertAttempt({ id: 'rat_p', state: 'submitted', pdRunUrn: null });
    const deps = { ...orchestrator(done(30)), mirrorFinal: vi.fn(async () => undefined) };
    expect(await reconcileRunnerAttempts(db, deps, NOW)).toMatchObject({ settled: 1 });
    expect(deps.mirrorFinal).not.toHaveBeenCalled();
  });

  it('a mirror that throws leaves the settle standing and the batch counted', async () => {
    await insertAttempt({ id: 'rat_x', state: 'submitted' });
    const deps = {
      ...orchestrator(done(30)),
      mirrorFinal: vi.fn(async () => {
        throw new Error('module not found');
      }),
    };
    expect(await reconcileRunnerAttempts(db, deps, NOW)).toMatchObject({ settled: 1 });
    expect(await row('rat_x')).toMatchObject({ state: 'settled', charged_amount: 30 });
  });

  it('backs a held attempt off, so it is not polled again in the next passes', async () => {
    await insertAttempt({ id: 'rat_h', state: 'submitted' });
    const deps = orchestrator(null);
    expect(await reconcileRunnerAttempts(db, deps, new Date())).toMatchObject({ held: 1 });
    expect(await reconcileRunnerAttempts(db, deps, new Date())).toMatchObject({ held: 0 });
    expect(deps.getWorkflow).toHaveBeenCalledTimes(1);
    expect((await row('rat_h')).state).toBe('submitted');
  });

  it('cancels on the live usage estimate while cost.total still reads 0', async () => {
    await insertAttempt({ id: 'rat_live', state: 'submitted' });
    const deps = orchestrator({
      status: 'processing',
      tags: ['app-block:app_r'],
      cost: { total: 0 },
      steps: [{ $type: 'customComfy', output: { usage: { estimatedCost: 91.2 } } }],
    });
    deps.cancelWorkflow.mockResolvedValueOnce(200);
    await reconcileRunnerAttempts(db, deps, NOW);
    expect(deps.cancelWorkflow).toHaveBeenCalledWith(`${USER}-wf-rat_live`);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'runner-attempt-over-ceiling',
        payload: expect.objectContaining({ observedCost: 92, ceiling: 90, status: 200 }),
      })
    );
  });

  it('a cancel the orchestrator refuses releases its marker, so the next run retries it', async () => {
    await insertAttempt({ id: 'rat_cf', state: 'submitted' });
    const deps = orchestrator(done(95, 'processing'));
    deps.cancelWorkflow.mockRejectedValueOnce(
      Object.assign(new Error('cancelWorkflow failed'), { status: 403 })
    );
    await reconcileRunnerAttempts(db, deps, NOW);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ outcome: 'cancel_failed', status: 403 }),
      })
    );
    expect(redisMock.redis.del).toHaveBeenCalledWith('blocks:runner-over-ceiling-cancel:rat_cf');
    await reconcileRunnerAttempts(db, deps, later());
    expect(deps.cancelWorkflow).toHaveBeenCalledTimes(2);
  });

  it('holds a workflow owned by another user, and settles nothing', async () => {
    await insertAttempt({ id: 'rat_x', state: 'submitted', workflowId: '777-wf-x' });
    expect(await reconcileRunnerAttempts(db, orchestrator(done(1)), NOW)).toMatchObject({
      held: 1,
      settled: 0,
    });
    expect((await row('rat_x')).state).toBe('submitted');
    expect(redisMock.sysRedis.decrBy).not.toHaveBeenCalled();
  });

  it('holds a workflow not tagged for the app, and settles nothing', async () => {
    await insertAttempt({ id: 'rat_t', state: 'submitted' });
    const orch = orchestrator({ ...done(1), tags: ['app-block:app_other'] });
    expect(await reconcileRunnerAttempts(db, orch, NOW)).toMatchObject({ held: 1, settled: 0 });
    expect((await row('rat_t')).state).toBe('submitted');
    expect(redisMock.sysRedis.decrBy).not.toHaveBeenCalled();
  });

  it('cancels a running workflow past its reserved ceiling once, and never refunds it', async () => {
    await insertAttempt({ id: 'rat_c', state: 'submitted' });
    const orch = orchestrator(done(95, 'processing'));
    await reconcileRunnerAttempts(db, orch, NOW);
    expect(orch.cancelWorkflow).toHaveBeenCalledWith(`${USER}-wf-rat_c`);
    redisMock.redis.set.mockImplementation((async () => null) as never); // the marker is held
    expect(await reconcileRunnerAttempts(db, orch, later())).toMatchObject({ running: 1 });
    expect(orch.cancelWorkflow).toHaveBeenCalledTimes(1);
    expect((await row('rat_c')).state).toBe('submitted');
    expect(redisMock.sysRedis.decrBy).not.toHaveBeenCalled();
  });

  it('rotates running rows, so a finished one past a full batch settles by the next pass', async () => {
    const t0 = new Date(Date.now() - 10 * 60_000);
    await insertAttempt({ id: 'rat_run1', state: 'submitted', updatedAt: t0 });
    await insertAttempt({ id: 'rat_run2', state: 'submitted', updatedAt: t0 });
    await insertAttempt({
      id: 'rat_done',
      state: 'submitted',
      updatedAt: new Date(t0.getTime() + 1000),
    });
    const deps = orchestrator(null);
    deps.getWorkflow.mockImplementation((async (id: string) => ({
      id,
      ...(id.endsWith('rat_done') ? done(30) : done(10, 'processing')),
    })) as never);
    expect(await reconcileRunnerAttempts(db, deps, new Date(), 2)).toMatchObject({ running: 2 });
    expect(await reconcileRunnerAttempts(db, deps, new Date(), 2)).toMatchObject({ settled: 1 });
    expect((await row('rat_done')).state).toBe('settled');
  });

  it('leaves a running workflow within its ceiling alone', async () => {
    await insertAttempt({ id: 'rat_w', state: 'submitted' });
    const orch = orchestrator(done(90, 'processing'));
    expect(await reconcileRunnerAttempts(db, orch, NOW)).toMatchObject({ running: 1 });
    expect(orch.cancelWorkflow).not.toHaveBeenCalled();
  });
});

describe('sweepRunnerAttempts', () => {
  const stale = new Date(NOW.getTime() - RUNNER_ATTEMPT_STALE_MS - 1000);
  const fresh = new Date(NOW.getTime() - RUNNER_ATTEMPT_STALE_MS + 60_000);

  it('refunds a stale reserved attempt and moves a stale submitting one to unknown, unrefunded', async () => {
    await insertAttempt({ id: 'rat_s1', state: 'reserved', updatedAt: stale, reservation: null });
    await insertAttempt({ id: 'rat_s2', state: 'submitting', updatedAt: stale, workflowId: null });
    await insertAttempt({ id: 'rat_s3', state: 'reserved', updatedAt: fresh, reservation: null });
    expect(await sweepRunnerAttempts(db, NOW)).toMatchObject({ refunded: 1, unknown: 1 });
    expect((await row('rat_s1')).state).toBe('refunded');
    expect((await row('rat_s2')).state).toBe('unknown');
    expect((await row('rat_s3')).state).toBe('reserved');
    expect(redisMock.sysRedis.decrBy).not.toHaveBeenCalled();
  });

  it('counts unknown attempts held for more than an hour', async () => {
    await insertAttempt({
      id: 'rat_u',
      state: 'unknown',
      updatedAt: new Date(NOW.getTime() - 61 * 60_000),
    });
    expect(await sweepRunnerAttempts(db, NOW)).toMatchObject({ unknownStale: 1 });
  });

  it('pushes an alarmed unknown attempt forward, so the next sweep does not alarm it again', async () => {
    await insertAttempt({
      id: 'rat_u2',
      state: 'unknown',
      updatedAt: new Date(NOW.getTime() - 61 * 60_000),
    });
    expect(await sweepRunnerAttempts(db, NOW)).toMatchObject({ unknownStale: 1 });
    expect(await sweepRunnerAttempts(db, later())).toMatchObject({ unknownStale: 0 });
    // …and it comes back: six hours on, the same row alarms again.
    const sixHoursOn = new Date(Date.now() + 6 * 60 * 60_000 + 120_000);
    expect(await sweepRunnerAttempts(db, sixHoursOn)).toMatchObject({ unknownStale: 1 });
    expect((await row('rat_u2')).state).toBe('unknown');
  });
});

describe('recipe-run links on the attempt ledger', () => {
  const URN = 'urn:data.civitai.com:recipe-runs/runs/r1';

  it('links a run once: a second link never moves it to another recipe-run', async () => {
    await insertAttempt({ id: 'att_l', state: 'submitted', pdRunUrn: null });
    await linkAttempt(db, 'att_l', URN);
    await linkAttempt(db, 'att_l', 'urn:data.civitai.com:recipe-runs/runs/other');
    expect(await readAttemptLink('att_l', db)).toEqual({ urn: URN, charged: null });
  });

  it('reads no link for an attempt that is not there', async () => {
    expect(await readAttemptLink('att_none', db)).toBeNull();
  });

  it('reads the latest attempt of a run in any state, and none for a run with no attempt', async () => {
    expect(await latestAttempt(db, 'run_x')).toBeNull();
    await insertAttempt({ id: 'run_x', state: 'refunded', workflowId: null, pdRunUrn: null });
    await pg.query(
      `INSERT INTO runner_run_attempts (attempt_id, run_id, attempt_no, user_id, runner_client_id,
         app_block_id, authorization_id, state, reserved_amount, workflow_id, external_id)
       VALUES ('run_x_2', 'run_x', 2, $1, 'rcl_r', 'apb_r', 'rra_r', 'submitting', 90, NULL,
         'block:apb_r:run_x_2')`,
      [USER]
    );
    expect(await latestAttempt(db, 'run_x')).toEqual({
      attemptId: 'run_x_2',
      state: 'submitting',
      workflowId: null,
    });
  });
});
