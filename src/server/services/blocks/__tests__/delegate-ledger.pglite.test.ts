import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { envMock } from '~/__tests__/mocks/env.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { delegateGrantReads } from '@civitai/db-queries/block-delegate';
import { SYSTEM_CLIENT_OWNER_ID } from '~/server/services/blocks/runner-mint.service';
import {
  releaseSupersededDelegateAttempts,
  reserveDelegateAttempt,
  transitionDelegateAttempt,
} from '~/server/services/blocks/delegate-ledger.service';
import {
  DELEGATE_RESERVED_STALE_MS,
  reconcileDelegateAttempts,
  sweepDelegateAttempts,
  type DelegateReconcileDeps,
} from '~/server/services/blocks/delegate-reconcile.service';

/**
 * The delegate attempt ledger over the real migrations: what counts against the user's offline cap,
 * what a reserve refuses, that a row moves once, and that the reconciler settles a row once to the
 * workflow's actual charge. PGlite has one connection, so the `FOR UPDATE` lock is exercised in
 * `delegate-ledger.concurrency.pg.test.ts` instead. Ids are invented.
 */

const MIGRATIONS = [
  '20271204120000_recipe_runner_ledger',
  '20280103120000_block_delegate_mint',
].map((m) =>
  join(process.cwd(), `packages/civitai-db-schema/prisma/migrations/${m}/migration.sql`)
);
const USER = 990000501;
const CLIENT = 'dcl_ledger';
const APP_BLOCK = 'apb_dl';
const NOW = new Date('2026-12-03T12:00:00Z');

let pg: PGlite;
const db = pgliteKysely(() => pg);

const reserve = (amount: number, over: { appBlockId?: string; externalId?: string } = {}) =>
  reserveDelegateAttempt(db, {
    userId: USER,
    clientId: CLIENT,
    appBlockId: over.appBlockId ?? APP_BLOCK,
    amount,
    now: NOW,
    externalId: over.externalId,
  });

const used = () =>
  delegateGrantReads(db).capUsed(USER, CLIENT, new Date(NOW.getTime() - 7 * 86_400_000));

/** Make an attempt older than the retry-settled window: reserved 11 minutes before NOW. */
const age = (id: string) =>
  pg.query(`UPDATE block_delegate_attempts SET created_at = $2 WHERE attempt_id = $1`, [
    id,
    new Date(NOW.getTime() - 11 * 60_000),
  ]);

/** Set when an attempt was reserved, `minutes` before NOW. */
const reservedAgo = (id: string, minutes: number) =>
  pg.query(`UPDATE block_delegate_attempts SET created_at = $2 WHERE attempt_id = $1`, [
    id,
    new Date(NOW.getTime() - minutes * 60_000),
  ]);

const rowOf = async (id: string) =>
  (
    await pg.query<{ state: string; charged_amount: number | null; settled_at: Date | null }>(
      `SELECT state, charged_amount, settled_at FROM block_delegate_attempts WHERE attempt_id = $1`,
      [id]
    )
  ).rows[0];

beforeEach(async () => {
  vi.clearAllMocks();
  envMock.set({ ORCHESTRATOR_MODE: 'prod' });
  pg = new PGlite();
  await pg.exec(`
    CREATE TABLE "User" (id int PRIMARY KEY);
    CREATE TABLE "OauthClient" (id text PRIMARY KEY, "userId" int, "isConfidential" boolean,
      "skipConsent" boolean, grants text[], "accessMode" text);
    CREATE TABLE app_blocks (id text PRIMARY KEY, app_id text, block_id text, status text);
    CREATE TABLE "OauthConsent" (id serial PRIMARY KEY, "userId" int, "clientId" text,
      "offlineGrantedAt" timestamp(3));
    INSERT INTO "User" VALUES (${USER});
    INSERT INTO "OauthClient" VALUES
      ('${CLIENT}', ${SYSTEM_CLIENT_OWNER_ID}, true, false, '{authorization_code,refresh_token}', 'open');
    INSERT INTO app_blocks VALUES ('${APP_BLOCK}', 'app_dl', 'blk_dl', 'approved'),
      ('apb_other', 'app_other', 'blk_other', 'approved');
  `);
  for (const m of MIGRATIONS) await pg.exec(readFileSync(m, 'utf8'));
  await pg.exec(`
    INSERT INTO block_delegate_bindings (client_id, app_block_id, created_by_user_id)
      VALUES ('${CLIENT}', '${APP_BLOCK}', 1);
    INSERT INTO "OauthConsent" ("userId", "clientId", "offlineGrantedAt", "offlineBuzzLimit", "offlineBuzzPeriod")
      VALUES (${USER}, '${CLIENT}', '2026-12-01 00:00:00', 100, 'week');
  `);
});

describe('reserveDelegateAttempt', () => {
  it('sums reserves against the cap and refuses the one that would pass it', async () => {
    const accepted: string[] = [];
    for (let i = 0; i < 6; i++) {
      const r = await reserve(15);
      expect(r.ok, `reserve ${i}`).toBe(true);
      if (r.ok) accepted.push(r.attemptId);
    }
    expect(await used()).toBe(90);
    expect(await reserve(15)).toEqual({ ok: false, refusal: 'cap' });
    // The refusal wrote nothing.
    expect(await used()).toBe(90);
    // What is left still fits.
    expect((await reserve(10)).ok).toBe(true);
  });

  it('a refunded attempt frees its amount; unknown, submitted and failed-with-charge keep counting', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await reserve(20);
      if (!r.ok) throw new Error('reserve');
      ids.push(r.attemptId);
    }
    expect(await transitionDelegateAttempt(db, ids[0], 'reserved', 'refunded')).toBe(true);
    expect(await transitionDelegateAttempt(db, ids[1], 'reserved', 'unknown')).toBe(true);
    expect(
      await transitionDelegateAttempt(db, ids[2], 'reserved', 'submitted', { workflowId: 'wf' })
    ).toBe(true);
    expect(
      await transitionDelegateAttempt(db, ids[2], 'submitted', 'failed', { chargedAmount: 5 })
    ).toBe(true);
    // 0 (refunded) + 20 (unknown) + 5 (failed, charged) + 20 (reserved)
    expect(await used()).toBe(45);
  });

  it('a retry submitted under the same external id releases the ambiguous attempt, once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await reserve(20);
      if (!r.ok) throw new Error('reserve');
      ids.push(r.attemptId);
    }
    const [ambiguous, other, retry] = ids;
    await transitionDelegateAttempt(db, ambiguous, 'reserved', 'unknown', { externalId: 'ext_k1' });
    await transitionDelegateAttempt(db, other, 'reserved', 'unknown', { externalId: 'ext_k2' });
    await transitionDelegateAttempt(db, retry, 'reserved', 'submitted', {
      workflowId: 'wf_k1',
      externalId: 'ext_k1',
    });
    expect(await used()).toBe(60);

    const release = { attemptId: retry, externalId: 'ext_k1', workflowId: 'wf_k1' };
    // Still young: its submit may be in flight, so both keep counting.
    expect(await releaseSupersededDelegateAttempts(db, release)).toEqual({
      unknown: 0,
      duplicate: false,
    });
    expect(await used()).toBe(60);
    await age(ambiguous);
    await age(other);
    expect(await releaseSupersededDelegateAttempts(db, release)).toEqual({
      unknown: 1,
      duplicate: false,
    });
    expect((await rowOf(ambiguous)).state).toBe('refunded');
    // Another key's ambiguous attempt is a different workflow: it keeps counting.
    expect((await rowOf(other)).state).toBe('unknown');
    expect(await used()).toBe(40);
    expect(await releaseSupersededDelegateAttempts(db, release)).toEqual({
      unknown: 0,
      duplicate: false,
    });
  });

  it('a same-key retry may use the headroom its ambiguous attempt holds, and only that', async () => {
    const spent = await reserve(40);
    const ambiguous = await reserve(50, { externalId: 'ext_k1' });
    if (!spent.ok || !ambiguous.ok) throw new Error('reserve');
    await transitionDelegateAttempt(db, ambiguous.attemptId, 'reserved', 'unknown');
    // Young: its submit may still be in flight, so the retry gets no credit yet.
    expect(await reserve(50, { externalId: 'ext_k1' })).toEqual({ ok: false, refusal: 'cap' });
    await age(ambiguous.attemptId);
    // 100 cap, 90 counted: one 50 generation is over half of what is left.
    expect(await reserve(50, { externalId: 'ext_other' })).toEqual({ ok: false, refusal: 'cap' });
    expect(await reserve(50)).toEqual({ ok: false, refusal: 'cap' });
    expect(await reserve(61, { externalId: 'ext_k1' })).toEqual({ ok: false, refusal: 'cap' });
    expect((await reserve(50, { externalId: 'ext_k1' })).ok).toBe(true);
  });

  it('a same-key retry is admitted when its ambiguous attempt holds the rest of the cap', async () => {
    const spent = await reserve(40);
    const ambiguous = await reserve(60, { externalId: 'ext_k1' });
    if (!spent.ok || !ambiguous.ok) throw new Error('reserve');
    await transitionDelegateAttempt(db, ambiguous.attemptId, 'reserved', 'unknown');
    await age(ambiguous.attemptId);
    expect(await reserve(1)).toEqual({ ok: false, refusal: 'cap' });
    expect((await reserve(60, { externalId: 'ext_k1' })).ok).toBe(true);
  });

  it('credits a same-key retry only with an ambiguous attempt still inside the cap period', async () => {
    const ambiguous = await reserve(50, { externalId: 'ext_k1' });
    if (!ambiguous.ok) throw new Error('reserve');
    await transitionDelegateAttempt(db, ambiguous.attemptId, 'reserved', 'unknown');
    // Out of the weekly period: no longer in capUsed, so it frees nothing for the retry.
    await reservedAgo(ambiguous.attemptId, 8 * 24 * 60);
    expect((await reserve(90)).ok).toBe(true);
    expect(await reserve(50, { externalId: 'ext_k1' })).toEqual({ ok: false, refusal: 'cap' });
    expect((await reserve(10, { externalId: 'ext_k1' })).ok).toBe(true);
  });

  it('a second attempt submitted as a workflow an older attempt holds is refunded, once', async () => {
    const first = await reserve(30, { externalId: 'ext_k1' });
    const second = await reserve(30, { externalId: 'ext_k1' });
    if (!first.ok || !second.ok) throw new Error('reserve');
    await pg.query(
      `UPDATE block_delegate_attempts SET created_at = created_at + interval '1 second' WHERE attempt_id = $1`,
      [second.attemptId]
    );
    const on = { workflowId: 'wf_k1', externalId: 'ext_k1' };
    await transitionDelegateAttempt(db, first.attemptId, 'reserved', 'submitted', on);
    await transitionDelegateAttempt(db, second.attemptId, 'reserved', 'submitted', on);
    expect(await used()).toBe(60);

    // The older attempt keeps the workflow whichever finalizer runs first.
    const forFirst = { attemptId: first.attemptId, ...on };
    expect(await releaseSupersededDelegateAttempts(db, forFirst)).toEqual({
      unknown: 0,
      duplicate: false,
    });
    const forSecond = { attemptId: second.attemptId, ...on };
    expect(await releaseSupersededDelegateAttempts(db, forSecond)).toEqual({
      unknown: 0,
      duplicate: true,
    });
    expect((await rowOf(first.attemptId)).state).toBe('submitted');
    expect((await rowOf(second.attemptId)).state).toBe('refunded');
    expect(await used()).toBe(30);
  });

  it('a row moves once: the second writer of the same move is told it lost', async () => {
    const r = await reserve(10);
    if (!r.ok) throw new Error('reserve');
    expect(await transitionDelegateAttempt(db, r.attemptId, 'reserved', 'refunded')).toBe(true);
    expect(await transitionDelegateAttempt(db, r.attemptId, 'reserved', 'refunded')).toBe(false);
    expect(await transitionDelegateAttempt(db, r.attemptId, 'reserved', 'submitted')).toBe(false);
    expect((await rowOf(r.attemptId)).state).toBe('refunded');
  });

  it('refuses a token for another app than the binding names', async () => {
    expect(await reserve(10, { appBlockId: 'apb_other' })).toEqual({
      ok: false,
      refusal: 'app_mismatch',
    });
  });

  it.each([
    [
      'binding suspended',
      `UPDATE block_delegate_bindings SET status = 'suspended', suspended_at = now()`,
      'binding',
    ],
    ['consent disconnected', `DELETE FROM "OauthConsent"`, 'consent'],
    ['offline grant declined', `UPDATE "OauthConsent" SET "offlineGrantedAt" = NULL`, 'consent'],
    [
      'app suspended',
      `UPDATE app_blocks SET status = 'suspended' WHERE id = '${APP_BLOCK}'`,
      'app_block',
    ],
    [
      'client also bound as a runner',
      `INSERT INTO runner_client_bindings (runner_client_id, app_block_id, created_by_user_id)
         VALUES ('${CLIENT}', 'apb_other', 1)`,
      'runner_bound',
    ],
  ])('refuses when %s', async (_, statement, refusal) => {
    expect((await reserve(10)).ok).toBe(true);
    await pg.exec(statement);
    expect(await reserve(10)).toEqual({ ok: false, refusal });
  });
});

const done = (total: number, status = 'succeeded') => ({
  status,
  tags: ['app-block:app_dl'],
  cost: { total },
});

function orchestrator(workflow: Record<string, unknown> | null) {
  return {
    getWorkflow: vi.fn(async (id: string) => (workflow ? { id, ...workflow } : null)),
  } as unknown as DelegateReconcileDeps & { getWorkflow: ReturnType<typeof vi.fn> };
}

async function submitted(amount: number) {
  const r = await reserve(amount);
  if (!r.ok) throw new Error('reserve');
  await transitionDelegateAttempt(db, r.attemptId, 'reserved', 'submitted', {
    workflowId: `${USER}-wf-${r.attemptId}`,
    externalId: `block:${APP_BLOCK}:k`,
  });
  return r.attemptId;
}

const later = () => new Date(Date.now() + 120_000);

describe('reconcileDelegateAttempts', () => {
  it('settles a succeeded workflow to its actual charge, so the cap counts what was spent', async () => {
    const id = await submitted(40);
    const counts = await reconcileDelegateAttempts(db, orchestrator(done(26)), later());
    expect(counts).toMatchObject({ settled: 1 });
    expect(await rowOf(id)).toMatchObject({ state: 'settled', charged_amount: 26 });
    expect(await used()).toBe(26);
  });

  it('is idempotent: a second pass writes nothing', async () => {
    const id = await submitted(40);
    await reconcileDelegateAttempts(db, orchestrator(done(26)), later());
    const first = await rowOf(id);
    const again = orchestrator(done(99));
    const counts = await reconcileDelegateAttempts(db, again, later());
    expect(counts).toMatchObject({ settled: 0 });
    expect(again.getWorkflow).not.toHaveBeenCalled();
    expect(await rowOf(id)).toEqual(first);
  });

  it('a failed workflow that charged nothing is refunded; one that charged keeps its charge', async () => {
    const free = await submitted(30);
    await reconcileDelegateAttempts(db, orchestrator(done(0, 'failed')), later());
    expect(await rowOf(free)).toMatchObject({ state: 'refunded', charged_amount: 0 });
    const charged = await submitted(30);
    await reconcileDelegateAttempts(db, orchestrator(done(7, 'failed')), later());
    expect(await rowOf(charged)).toMatchObject({ state: 'failed', charged_amount: 7 });
    expect(await used()).toBe(7);
  });

  it('leaves a running workflow, and holds one owned by someone else', async () => {
    const id = await submitted(30);
    expect(
      await reconcileDelegateAttempts(
        db,
        orchestrator({ ...done(0), status: 'processing' }),
        later()
      )
    ).toMatchObject({ running: 1 });
    expect((await rowOf(id)).state).toBe('submitted');
    await pg.query(`UPDATE block_delegate_attempts SET workflow_id = '1-wf-x', updated_at = $1`, [
      new Date(NOW.getTime() - 60_000),
    ]);
    expect(await reconcileDelegateAttempts(db, orchestrator(done(10)), later())).toMatchObject({
      held: 1,
    });
    expect((await rowOf(id)).state).toBe('submitted');
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'block-delegate-reconcile-held' })
    );
  });
});

describe('sweepDelegateAttempts', () => {
  it('moves a reserved row its submit never moved to unknown, still counted', async () => {
    const r = await reserve(25);
    if (!r.ok) throw new Error('reserve');
    await pg.query(`UPDATE block_delegate_attempts SET updated_at = $1`, [
      new Date(NOW.getTime() - DELEGATE_RESERVED_STALE_MS - 1000),
    ]);
    expect(await sweepDelegateAttempts(db, NOW)).toMatchObject({ unknown: 1 });
    expect((await rowOf(r.attemptId)).state).toBe('unknown');
    expect(await used()).toBe(25);
  });

  it('refunds an unknown attempt only against a retry reserved once it was old enough', async () => {
    const early = await reserve(25, { externalId: 'ext_k1' });
    const earlyRetry = await reserve(25, { externalId: 'ext_k1' });
    const late = await reserve(25, { externalId: 'ext_k2' });
    const lateRetry = await reserve(25, { externalId: 'ext_k2' });
    if (!early.ok || !earlyRetry.ok || !late.ok || !lateRetry.ok) throw new Error('reserve');
    for (const [ambiguous, retry, wf] of [
      [early, earlyRetry, 'wf_k1'],
      [late, lateRetry, 'wf_k2'],
    ] as const) {
      await transitionDelegateAttempt(db, ambiguous.attemptId, 'reserved', 'unknown');
      await transitionDelegateAttempt(db, retry.attemptId, 'reserved', 'submitted', {
        workflowId: wf,
      });
      await reservedAgo(ambiguous.attemptId, 11);
    }
    // Retried 5 minutes after the ambiguous attempt: its submit may still have been in flight, so
    // the retry may be a second workflow. Both keep counting, however old they get.
    await reservedAgo(earlyRetry.attemptId, 6);
    await reservedAgo(lateRetry.attemptId, 0);
    expect(await sweepDelegateAttempts(db, NOW)).toMatchObject({ retried: 1 });
    expect((await rowOf(early.attemptId)).state).toBe('unknown');
    expect((await rowOf(late.attemptId)).state).toBe('refunded');
    expect(await used()).toBe(75);
  });

  it('leaves a fresh reserved row alone', async () => {
    const r = await reserve(25);
    if (!r.ok) throw new Error('reserve');
    expect(await sweepDelegateAttempts(db, NOW)).toMatchObject({ unknown: 0 });
    expect((await rowOf(r.attemptId)).state).toBe('reserved');
  });
});
