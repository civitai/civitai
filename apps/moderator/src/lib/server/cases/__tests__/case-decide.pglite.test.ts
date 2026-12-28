import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Kysely } from 'kysely';
import type { PGlite } from '@electric-sql/pglite';
import type { DB } from '@civitai/db-schema/kysely';
import { mintAccessToken } from '@civitai/db-queries/access-token';
import { caseDecision, type CaseDecision } from '@civitai/moderation';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

vi.mock('../../db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
const { decideCase, reopenCase, reviewLateInfo } = await import('../case-decide');
const { readCase } = await import('../case-state');
const { UNDONE_STATE } = await import('../backlog-import');
const { linkCase, unlinkCase } = await import('../case-link');
const { caseTick } = await import('../case-tick');
const { casePartyAction, casePartyView } = await import('../case-party');
const { fileIntakeCase } = await import('../intake');
const { listFiledCases } = await import('../cases.service');
const { loadCaseDetail } = await import('../case-detail');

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

const decide = async (ref: string, decision: CaseDecision) =>
  decideCase(
    ref,
    { decision, reason: 'why', seen: (await readCase(db, ref))?.seen },
    { actorId: MOD, db, readLive: async () => ({ kind: 'down', removedAt: null, source: null }) }
  );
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

const partyAct = (
  c: { publicRef: string; token: string },
  actionId: string,
  at: string,
  values: Record<string, string[]> = {}
) =>
  casePartyAction(
    {
      publicRef: c.publicRef,
      token: c.token,
      ip: '203.0.113.9',
      submissionId: crypto.randomUUID(),
      actionId,
      values,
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
    filingAlert: async () => undefined,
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

    await decide(closed.publicRef, 'rejected');

    expect(await tick('2026-11-23T12:15:00Z', alerts)).toMatchObject({ evaluated: 1, alerted: 1 });
    expect(alerts.join('\n')).toContain(control.publicRef);
    expect(alerts.join('\n')).not.toContain(closed.publicRef);
    expect(await record(closed.publicRef)).toMatchObject({
      decision: 'rejected',
      handled_by_id: MOD,
    });
    expect((await record(closed.publicRef)).decided_at).not.toBeNull();
    expect(await events(closed.publicRef)).toEqual([
      { type: 'decided', actor_id: MOD, data: { decision: 'rejected', reason: 'why', kept: [] } },
    ]);
  });

  it('refuses a second close and a close while a restore window is open', async () => {
    const c = await fileCase();
    await decide(c.publicRef, 'rejected');
    await expect(decide(c.publicRef, 'rejected')).rejects.toMatchObject({
      status: 409,
    });
    expect((await record(c.publicRef)).decision).toBe('rejected');

    const restoring = await fileCase();
    await pg.query(
      "UPDATE case_record SET restore_earliest_at = '2026-11-21T00:00:00Z', restore_latest_at = '2099-01-01T00:00:00Z' WHERE public_ref = $1",
      [restoring.publicRef]
    );
    await expect(decide(restoring.publicRef, 'rejected')).rejects.toMatchObject({
      status: 409,
      message: 'A restore window is open on this case.',
    });
    expect((await record(restoring.publicRef)).decision).toBeNull();

    await expect(decide('TD-26-000000', 'rejected')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('decides a case a party already ended, keeping the time the party ended it', async () => {
    const c = await fileCase();
    await partyAct(c, 'withdraw', '2026-11-21T09:00:00Z');
    const before = (await record(c.publicRef)).decided_at;
    expect(before).not.toBeNull();
    await decide(c.publicRef, 'withdrawn');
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

  it("leaves a moderator's decision in place through party actions, and stops its clocks", async () => {
    const c = await fileCase();
    await decide(c.publicRef, 'rejected');
    const decided = await record(c.publicRef);

    // Still open to the party, and shown as decided.
    const view = await casePartyView(
      { publicRef: c.publicRef, token: c.token, ip: '203.0.113.9' },
      { db, mainDb, rateLimit: () => undefined }
    );
    expect(view.decided).toMatchObject({ decision: 'rejected' });
    expect(view.actions.map((a) => a.id)).toContain('withdraw');

    await partyAct(c, 'withdraw', '2026-11-22T09:00:00Z');
    expect(await record(c.publicRef)).toEqual(decided);
    await partyAct(c, 'reinstate', '2026-11-22T10:00:00Z');
    expect(await record(c.publicRef)).toEqual(decided);

    const alerts: string[] = [];
    expect(await tick(OVERDUE, alerts)).toMatchObject({ evaluated: 0, overdue: 0, alerted: 1 });
    expect(alerts).toEqual([expect.stringMatching(/^[^\n]*sent after its Decision[^\n]*$/)]);
  });
});

describe('reopenCase', () => {
  it('keeps a case closed that a party ended, while clearing the decision', async () => {
    const c = await fileCase();
    await partyAct(c, 'withdraw', '2026-11-21T09:00:00Z');
    const ended = (await record(c.publicRef)).decided_at;
    await decide(c.publicRef, 'withdrawn');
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
    await decide(c.publicRef, 'rejected');
    expect(await reopenCase(c.publicRef, 'closed the wrong case', { actorId: 7, db })).toEqual({
      partyNotified: false,
      partyEnded: false,
    });
    expect(await record(c.publicRef)).toMatchObject({ decision: null, decided_at: null });
    expect(await events(c.publicRef)).toEqual([
      { type: 'decided', actor_id: MOD, data: { decision: 'rejected', reason: 'why', kept: [] } },
      { type: 'undecided', actor_id: 7, data: { reason: 'closed the wrong case' } },
    ]);
    const alerts: string[] = [];
    expect(await tick(OVERDUE, alerts)).toMatchObject({ evaluated: 1, alerted: 1 });

    await decide(c.publicRef, 'not_actionable');
    await pg.query(
      `INSERT INTO case_notice (case_id, target_key, notice_id, recipient_role, address_hash, status, sent_at, subject_snapshot)
       SELECT id, 0, 'decision', 'claimant', 'h', 'sent', now() + interval '1 second', 's' FROM case_record WHERE public_ref = $1`,
      [c.publicRef]
    );
    const [listed] = await listFiledCases({ db });
    expect(listed).toMatchObject({ decision: 'not_actionable', partyNotified: true });
    expect(await reopenCase(c.publicRef, 'new evidence', { actorId: MOD, db })).toEqual({
      partyNotified: true,
      partyEnded: false,
    });
  });
});

describe('information sent after the Decision', () => {
  let alerts: string[];
  beforeEach(() => {
    alerts = [];
  });
  const at = (minutes: number) =>
    new Date(Date.parse('2026-12-10T00:00:00Z') + minutes * 60_000).toISOString();
  const add = (c: { publicRef: string; token: string }, n: number, minutes: number) =>
    partyAct(c, 'add-info', at(minutes), { urls: [`https://civitai.com/images/${n}`] });
  const actor = () => ({ actorId: MOD, db });
  const decided = async () => {
    const c = await fileCase();
    await decide(c.publicRef, 'rejected');
    return c;
  };
  /** The event the case page would mark reviewed, checked against the list's badge. */
  const flag = async (ref: string) => {
    const detail = await loadCaseDetail(ref, { pii: false, actorId: MOD, via: 'page', db });
    const listed = (await listFiledCases({ db })).find((r) => r.publicRef === ref);
    expect(listed!.lateInfo).toBe(detail!.lateInfoEventId !== null);
    return detail!.lateInfoEventId;
  };

  it('is alerted once and flagged on a decided case, with no party text', async () => {
    const c = await decided();
    expect(await flag(c.publicRef)).toBeNull();
    expect(await tick(at(0), alerts)).toMatchObject({ alerted: 0 });
    await add(c, 9, 1);
    expect(await tick(at(15), alerts)).toMatchObject({ evaluated: 0, alerted: 1 });
    expect(alerts[0]).toContain(`${c.publicRef} `);
    expect(alerts[0]).toContain('sent after its Decision');
    expect(alerts[0]).not.toMatch(/images\/9|example\.com/);
    expect(await flag(c.publicRef)).not.toBeNull();
    expect(await tick(at(120), alerts)).toMatchObject({ alerted: 0 });
  });

  it('leaves an open case to its clocks', async () => {
    const c = await fileCase();
    await add(c, 9, 1);
    await tick(at(15), alerts);
    expect(alerts.join()).not.toContain('sent after its Decision');
    expect(await flag(c.publicRef)).toBeNull();
  });

  it('holds a second addition to the hour, then alerts it', async () => {
    const c = await decided();
    await add(c, 8, 1);
    await tick(at(15), alerts);
    await add(c, 9, 20);
    expect(await tick(at(30), alerts)).toMatchObject({ alerted: 0 });
    expect(await tick(at(75), alerts)).toMatchObject({ alerted: 1 });
  });

  it('retries an alert that did not go, unless it was reviewed first', async () => {
    const [c, reviewed] = [await decided(), await decided()];
    await add(c, 8, 1);
    await add(reviewed, 8, 1);
    expect(await tick(at(15), alerts, true)).toMatchObject({ alerted: 0, unsent: 2 });
    await reviewLateInfo(reviewed.publicRef, { seen: (await flag(reviewed.publicRef))! }, actor());
    expect(await tick(at(30), alerts)).toMatchObject({ alerted: 1, unsent: 0 });
    expect(alerts[0]).toContain(c.publicRef);
  });

  it('drops what was left unsent once a Decision or a Reopen makes it moot', async () => {
    const c = await fileCase();
    expect(await tick(at(0), alerts, true)).toMatchObject({ overdue: 1, alerted: 0 });
    await decide(c.publicRef, 'rejected');
    await add(c, 8, 1);
    expect(await tick(at(15), alerts, true)).toMatchObject({ unsent: 1 });
    expect(await tick(at(30), alerts)).toMatchObject({ alerted: 1 });
    expect(alerts.pop()).not.toContain('deadline');

    await add(c, 9, 80);
    await tick(at(90), alerts, true);
    await reopenCase(c.publicRef, 'new item', actor());
    await tick(at(105), alerts);
    expect(alerts.join()).toContain('deadline');
    expect(alerts.join()).not.toContain('sent after its Decision');
  });

  it('is cleared by a review of the newest item only', async () => {
    const c = await decided();
    await add(c, 8, 1);
    const seen = (await flag(c.publicRef))!;
    await add(c, 9, 2);
    await expect(reviewLateInfo(c.publicRef, { seen }, actor())).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/newer/),
    });
    await reviewLateInfo(c.publicRef, { seen: (await flag(c.publicRef))! }, actor());
    expect(await flag(c.publicRef)).toBeNull();
    await expect(reviewLateInfo(c.publicRef, { seen }, actor())).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/no new information/),
    });
    await add(c, 10, 3);
    expect(await flag(c.publicRef)).not.toBeNull();
  });

  it('is dropped by Reopen, and a second Decision starts clean', async () => {
    const c = await decided();
    await add(c, 8, 1);
    await reopenCase(c.publicRef, 'new item', actor());
    expect(await flag(c.publicRef)).toBeNull();
    await decide(c.publicRef, 'rejected');
    expect(await flag(c.publicRef)).toBeNull();
  });
});

describe('linking two cases', () => {
  const links = async (ref: string) =>
    (await loadCaseDetail(ref, { pii: false, actorId: MOD, via: 'page', db }))!.linkedCases;
  const deps = () => ({ actorId: MOD, db });

  it('shows on both cases with who linked them, and on neither party page', async () => {
    const [a, b] = [await fileCase(), await fileCase()];
    await linkCase(a.publicRef, b.publicRef, deps());
    expect(await links(a.publicRef)).toMatchObject([{ ref: b.publicRef, actorId: MOD }]);
    expect(await links(b.publicRef)).toMatchObject([{ ref: a.publicRef, actorId: MOD }]);
    for (const [mine, other] of [
      [a, b],
      [b, a],
    ]) {
      const view = await casePartyView(
        { publicRef: mine.publicRef, token: mine.token, ip: '203.0.113.9' },
        { db, mainDb, rateLimit: () => undefined }
      );
      expect(JSON.stringify(view)).toContain(mine.publicRef);
      expect(JSON.stringify(view)).not.toContain(other.publicRef);
    }
  });

  it('removes a link from either side, and lets it be made again', async () => {
    const [a, b, c] = [await fileCase(), await fileCase(), await fileCase()];
    await linkCase(a.publicRef, b.publicRef, deps());
    await linkCase(a.publicRef, c.publicRef, deps());
    await unlinkCase(b.publicRef, a.publicRef, deps());
    expect(await links(a.publicRef)).toMatchObject([{ ref: c.publicRef }]);
    expect(await links(b.publicRef)).toEqual([]);
    await linkCase(b.publicRef, a.publicRef, deps());
    expect(await links(b.publicRef)).toMatchObject([{ ref: a.publicRef }]);
  });

  it('drops a link to a case whose import was undone, and refuses a new one', async () => {
    const [a, b] = [await fileCase(), await fileCase()];
    await linkCase(a.publicRef, b.publicRef, deps());
    expect(await links(a.publicRef)).toHaveLength(1);
    await pg.query('UPDATE case_record SET state = $1 WHERE public_ref = $2', [
      UNDONE_STATE,
      b.publicRef,
    ]);
    expect(await links(a.publicRef)).toEqual([]);
    await expect(linkCase(a.publicRef, b.publicRef, deps())).rejects.toMatchObject({ status: 404 });
  });

  it('refuses itself, an unknown case, a repeat, and removing a link that is not there', async () => {
    const [a, b] = [await fileCase(), await fileCase()];
    const refused = (run: Promise<void>, status: number) =>
      expect(run).rejects.toMatchObject({ status });
    await refused(linkCase(a.publicRef, a.publicRef, deps()), 409);
    await refused(linkCase(a.publicRef, 'TD-26-000000', deps()), 404);
    await refused(unlinkCase(a.publicRef, b.publicRef, deps()), 409);
    await linkCase(a.publicRef, b.publicRef, deps());
    await refused(linkCase(b.publicRef, a.publicRef, deps()), 409);
    expect(await links(a.publicRef)).toHaveLength(1);
  });
});
