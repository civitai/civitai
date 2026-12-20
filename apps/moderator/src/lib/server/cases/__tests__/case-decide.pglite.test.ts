import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Kysely } from 'kysely';
import type { PGlite } from '@electric-sql/pglite';
import type { DB } from '@civitai/db-schema/kysely';
import { mintAccessToken } from '@civitai/db-queries/access-token';
import { caseDecision } from '@civitai/moderation';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
const { decideCase, reopenCase } = await import('../case-decide');
const { caseTick } = await import('../case-tick');
const { casePartyAction, casePartyView } = await import('../case-party');
const { fileIntakeCase } = await import('../intake');
const { listFiledCases } = await import('../cases.service');

const definition = processDefinitionSchema.parse({
  key: 'dmca-notice',
  title: 'DMCA copyright notice',
  mailbox: 'dmca@civitai.com',
  fields: [
    { id: 'urls', label: 'URLs', kind: 'urlList', required: true },
    { id: 'email', label: 'Email', kind: 'email', required: true },
  ],
  states: [
    { id: 'received', label: 'Received' },
    { id: 'reinstated', label: 'Reinstated', needsReview: true },
    { id: 'withdrawn', label: 'Withdrawn', needsReview: true, terminal: true },
  ],
  initialState: 'received',
  clocks: [{ id: 'removal', label: 'Removal', hours: 48, startsOn: 'receipt' }],
  publicActions: [
    { id: 'add-info', role: 'claimant', label: 'Add', fields: ['urls'], records: 'info-added' },
    {
      id: 'withdraw',
      role: 'claimant',
      label: 'Withdraw',
      fields: [],
      records: 'withdrawn',
      moveTo: 'withdrawn',
      from: ['received'],
    },
    {
      id: 'reinstate',
      role: 'claimant',
      label: 'Reinstate',
      fields: [],
      records: 'reinstated',
      moveTo: 'reinstated',
      from: ['withdrawn'],
    },
  ],
});

const MOD = 42;
const RECEIVED = new Date('2026-11-20T10:00:00Z');

// A decision and the party link read the real clock; the party link lives 30 days from RECEIVED, so
// pin it inside that window and after the party's own actions (Nov 21-22).
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));
});
afterAll(() => {
  vi.useRealTimers();
});
const OVERDUE = '2026-11-23T12:00:00Z';

let pg: PGlite;
let db: CasesDb;
let mainDb: Kysely<DB>;
let versionId: number;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  const d = await pg.query<{ id: number }>(
    "INSERT INTO process_definition (key) VALUES ('dmca-notice') RETURNING id"
  );
  const v = await pg.query<{ id: number }>(
    'INSERT INTO process_definition_version (definition_id, definition, created_by_id) VALUES ($1, $2, 1) RETURNING id',
    [d.rows[0].id, JSON.stringify(definition)]
  );
  versionId = Number(v.rows[0].id);
  const main = await freshPglite();
  await main.exec(`CREATE TABLE "AccessToken" (
    id serial PRIMARY KEY, "resourceType" text NOT NULL, "resourceId" integer NOT NULL,
    "tokenHash" text NOT NULL UNIQUE, "createdById" integer NOT NULL,
    "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" timestamp(3) NOT NULL, "revokedAt" timestamp(3));`);
  mainDb = new Kysely<DB>({ dialect: pgliteDialect(main) });
});

const fileCase = async () => {
  const c = await fileIntakeCase(
    {
      definition,
      versionId,
      values: { urls: ['https://civitai.com/images/7'], email: 'claimant@example.com' },
      receivedAt: RECEIVED,
    },
    { db }
  );
  const token = await mintAccessToken(mainDb, {
    resourceType: 'CaseParty',
    resourceId: c.partyId,
    createdById: -1,
    expiresAt: new Date(RECEIVED.getTime() + 30 * 86_400_000),
  });
  return { ...c, token };
};

const partyAct = (c: { publicRef: string; token: string }, actionId: string, at: string) =>
  casePartyAction(
    {
      publicRef: c.publicRef,
      token: c.token,
      ip: '203.0.113.9',
      submissionId: crypto.randomUUID(),
      actionId,
      values: {},
    },
    { db, mainDb, rateLimit: () => undefined, now: () => new Date(at) }
  );

const tick = (now: string, alerts: string[], fail = false) =>
  caseTick({
    db,
    now: () => new Date(now),
    alert: async (_subject, text) => {
      if (fail) throw new Error('webhook down');
      alerts.push(text);
    },
    heartbeat: { read: async () => null, write: async () => undefined },
  });

const record = async (publicRef: string) =>
  (
    await pg.query<{
      decision: string | null;
      decided_at: Date | null;
      handled_by_id: number | null;
    }>('SELECT decision, decided_at, handled_by_id FROM case_record WHERE public_ref = $1', [
      publicRef,
    ])
  ).rows[0];

const events = async (publicRef: string) =>
  (
    await pg.query<{ type: string; actor_id: number | null; data: Record<string, unknown> }>(
      `SELECT e.type, e.actor_id, e.data FROM case_event e JOIN case_record c ON c.id = e.case_id
       WHERE c.public_ref = $1 AND e.type IN ('decided', 'undecided') ORDER BY e.id`,
      [publicRef]
    )
  ).rows;

describe('decideCase', () => {
  it('stops the clock alerts of a closed case, including one owed but not yet sent', async () => {
    const closed = await fileCase();
    const control = await fileCase();
    const alerts: string[] = [];
    // The first run records both thresholds as owed and fails to send them.
    expect(await tick(OVERDUE, alerts, true)).toMatchObject({ evaluated: 2, unsent: 2 });

    await decideCase(closed.publicRef, 'removed', { actorId: MOD, db });

    expect(await tick('2026-11-23T12:15:00Z', alerts)).toMatchObject({ evaluated: 1, alerted: 1 });
    expect(alerts.join('\n')).toContain(control.publicRef);
    expect(alerts.join('\n')).not.toContain(closed.publicRef);
    expect(await record(closed.publicRef)).toMatchObject({
      decision: 'removed',
      handled_by_id: MOD,
    });
    expect((await record(closed.publicRef)).decided_at).not.toBeNull();
    expect(await events(closed.publicRef)).toEqual([
      { type: 'decided', actor_id: MOD, data: { decision: 'removed' } },
    ]);
  });

  it('refuses a second close and a close while a restore window is open', async () => {
    const c = await fileCase();
    await decideCase(c.publicRef, 'rejected', { actorId: MOD, db });
    await expect(decideCase(c.publicRef, 'removed', { actorId: MOD, db })).rejects.toMatchObject({
      status: 409,
    });
    expect((await record(c.publicRef)).decision).toBe('rejected');

    const restoring = await fileCase();
    await pg.query(
      "UPDATE case_record SET restore_earliest_at = '2026-11-21T00:00:00Z', restore_latest_at = '2099-01-01T00:00:00Z' WHERE public_ref = $1",
      [restoring.publicRef]
    );
    await expect(
      decideCase(restoring.publicRef, 'removed', { actorId: MOD, db })
    ).rejects.toMatchObject({ status: 409, message: 'A restore window is open on this case.' });
    expect((await record(restoring.publicRef)).decision).toBeNull();

    await expect(decideCase('TD-26-000000', 'removed', { actorId: MOD, db })).rejects.toMatchObject(
      {
        status: 404,
      }
    );
  });

  it('decides a case a party already ended, keeping the time the party ended it', async () => {
    const c = await fileCase();
    await partyAct(c, 'withdraw', '2026-11-21T09:00:00Z');
    const before = (await record(c.publicRef)).decided_at;
    expect(before).not.toBeNull();
    await decideCase(c.publicRef, 'withdrawn', { actorId: MOD, db });
    expect(await record(c.publicRef)).toMatchObject({ decision: 'withdrawn', decided_at: before });

    // Shown with the time of the decision, not the party's.
    const [listed] = await listFiledCases({ db });
    const view = await casePartyView(
      { publicRef: c.publicRef, token: c.token, ip: '203.0.113.9' },
      { db, mainDb, rateLimit: () => undefined }
    );
    expect(new Date(listed.decidedAt!).getTime()).toBeGreaterThan(before!.getTime());
    expect(new Date(view.decided!.at).getTime()).toBeGreaterThan(before!.getTime());
  });

  it('accepts only the decision values, in the form and in the table', async () => {
    expect(caseDecision.safeParse('closed').success).toBe(false);
    const c = await fileCase();
    await expect(
      pg.query("UPDATE case_record SET decision = 'closed' WHERE public_ref = $1", [c.publicRef])
    ).rejects.toThrow(/case_record_decision_check/);
    for (const d of caseDecision.options)
      await pg.query('UPDATE case_record SET decision = $1 WHERE public_ref = $2', [
        d,
        c.publicRef,
      ]);
  });

  it("leaves a moderator's decision in place through party actions, and keeps the case silent", async () => {
    const c = await fileCase();
    await decideCase(c.publicRef, 'removed', { actorId: MOD, db });
    const decided = await record(c.publicRef);

    // Still open to the party, and shown as decided.
    const view = await casePartyView(
      { publicRef: c.publicRef, token: c.token, ip: '203.0.113.9' },
      { db, mainDb, rateLimit: () => undefined }
    );
    expect(view.decided).toMatchObject({ decision: 'removed' });
    expect(view.actions.map((a) => a.id)).toContain('withdraw');

    await partyAct(c, 'withdraw', '2026-11-22T09:00:00Z');
    expect(await record(c.publicRef)).toEqual(decided);
    await partyAct(c, 'reinstate', '2026-11-22T10:00:00Z');
    expect(await record(c.publicRef)).toEqual(decided);

    const alerts: string[] = [];
    expect(await tick(OVERDUE, alerts)).toMatchObject({ evaluated: 0, alerted: 0 });
    expect(alerts).toEqual([]);
  });
});

describe('reopenCase', () => {
  it('keeps a case closed that a party ended, while clearing the decision', async () => {
    const c = await fileCase();
    await partyAct(c, 'withdraw', '2026-11-21T09:00:00Z');
    const ended = (await record(c.publicRef)).decided_at;
    await decideCase(c.publicRef, 'withdrawn', { actorId: MOD, db });
    expect(await reopenCase(c.publicRef, 'wrong outcome', { actorId: MOD, db })).toMatchObject({
      partyEnded: true,
    });
    expect(await record(c.publicRef)).toMatchObject({ decision: null, decided_at: ended });
  });

  it('refuses a case with no decision', async () => {
    const c = await fileCase();
    await expect(reopenCase(c.publicRef, 'wrong case', { actorId: MOD, db })).rejects.toMatchObject(
      {
        status: 409,
      }
    );
  });

  it('clears the decision so the clocks run again, keeping both events, and says if a party was told', async () => {
    const c = await fileCase();
    await decideCase(c.publicRef, 'removed', { actorId: MOD, db });
    expect(await reopenCase(c.publicRef, 'closed the wrong case', { actorId: 7, db })).toEqual({
      partyNotified: false,
      partyEnded: false,
    });
    expect(await record(c.publicRef)).toMatchObject({ decision: null, decided_at: null });
    expect(await events(c.publicRef)).toEqual([
      { type: 'decided', actor_id: MOD, data: { decision: 'removed' } },
      { type: 'undecided', actor_id: 7, data: { reason: 'closed the wrong case' } },
    ]);
    const alerts: string[] = [];
    expect(await tick(OVERDUE, alerts)).toMatchObject({ evaluated: 1, alerted: 1 });

    await decideCase(c.publicRef, 'partial', { actorId: MOD, db });
    await pg.query(
      `INSERT INTO case_notice (case_id, target_key, notice_id, recipient_role, address_hash, status, sent_at, subject_snapshot)
       SELECT id, 0, 'decision', 'claimant', 'h', 'sent', now() + interval '1 second', 's' FROM case_record WHERE public_ref = $1`,
      [c.publicRef]
    );
    const [listed] = await listFiledCases({ db });
    expect(listed).toMatchObject({ decision: 'partial', partyNotified: true });
    expect(await reopenCase(c.publicRef, 'new evidence', { actorId: MOD, db })).toEqual({
      partyNotified: true,
      partyEnded: false,
    });
  });
});
