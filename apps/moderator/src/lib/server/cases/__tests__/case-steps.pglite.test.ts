import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import type { CaseDecision } from '@civitai/moderation';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import type { CasesDb } from '../cases.db';
import type { StepInput } from '../case-steps';
import type { TargetLive } from '../case-target-live';
import { casesPglite } from './cases-pglite.harness';
import definitions from './step-definitions.json';

vi.mock('../../db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
vi.mock('../../clickhouse', () => ({ getClickhouse: () => ({}) }));
const { fileIntakeCase } = await import('../intake');
const { caseStepsView, pressStep, settleOwed, treatAsIntimate, undoStep } = await import(
  '../case-steps'
);
const { decideCase, reopenCase } = await import('../case-decide');
const { clearTargetRemoval, recordTargetRemoval } = await import('../case-target-removal');
const { caseTick } = await import('../case-tick');
const { listFiledCases } = await import('../cases.service');
const { revertSteps } = await import('../steps-revert');

const MOD = 42;
// A Tuesday with no holiday in the two weeks after it.
const RECEIVED = new Date('2026-12-01T18:00:00Z');
const at = (iso: string) => vi.setSystemTime(new Date(iso));
const HOUR = 3_600_000;
const later = (hours: number) => new Date(RECEIVED.getTime() + hours * HOUR).toISOString();

let pg: PGlite;
let db: CasesDb;
/** What the live site says, by item id; down unless set. */
let site: Record<number, TargetLive['kind']>;
/** An owner's own status on an item that is up, by item id. */
let ownerStatus: Record<number, string>;
let siteReadable: boolean;
const readLive = async (t: { entity_id: number | null }): Promise<TargetLive> => {
  if (!siteReadable) throw new Error('replica down');
  const kind = site[t.entity_id!] ?? 'down';
  return kind === 'down'
    ? { kind, removedAt: null, source: null }
    : kind === 'up'
    ? { kind, ownerStatus: ownerStatus[t.entity_id!] ?? null }
    : { kind };
};
const deps = () => ({ actorId: MOD, db, readLive });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  at(later(1));
  site = {};
  ownerStatus = {};
  siteReadable = true;
  ({ pg, db } = await casesPglite());
  for (const d of definitions) {
    const row = await pg.query<{ id: number }>(
      `INSERT INTO process_definition (key, enabled) VALUES ($1, true) RETURNING id`,
      [d.key]
    );
    await pg.query(
      `INSERT INTO process_definition_version (definition_id, definition, created_by_id) VALUES ($1, $2, 1)`,
      [row.rows[0].id, JSON.stringify(d)]
    );
  }
});
afterAll(() => {
  vi.useRealTimers();
});

async function file(key: string, items = [1]) {
  const { rows } = await pg.query<{ id: number }>(
    `SELECT v.id FROM process_definition_version v JOIN process_definition d ON d.id = v.definition_id WHERE d.key = $1`,
    [key]
  );
  const c = await fileIntakeCase(
    {
      definition: processDefinitionSchema.parse(definitions.find((d) => d.key === key)),
      versionId: Number(rows[0].id),
      values: {
        urls: items.map((i) => `https://civitai.com/images/${i}`),
        email: 'someone@example.com',
      },
      receivedAt: RECEIVED,
    },
    { db }
  );
  return c.publicRef;
}
const record = async (ref: string) =>
  (
    await pg.query<{
      id: number;
      state: string;
      decision: string | null;
      due_at: Date | null;
      decided_at: Date | null;
    }>('SELECT id, state, decision, due_at, decided_at FROM case_record WHERE public_ref = $1', [
      ref,
    ])
  ).rows[0];
const targetsOf = async (ref: string) =>
  (
    await pg.query<{ id: number; state: string }>(
      `SELECT t.id, t.state FROM case_target t JOIN case_record c ON c.id = t.case_id
       WHERE c.public_ref = $1 ORDER BY t.id`,
      [ref]
    )
  ).rows.map((t) => ({ ...t, id: Number(t.id) }));
const events = async () =>
  Number((await pg.query<{ n: number }>('SELECT count(*) AS n FROM case_event')).rows[0].n);
const view = async (ref: string) => (await caseStepsView(ref, { db }))!;
const owed = async (ref: string) => (await view(ref)).owed.map((o) => o.label);

const takeDown = async (ref: string, only?: number) => {
  for (const t of (await targetsOf(ref)).slice(0, only))
    await recordTargetRemoval(
      ref,
      t.id,
      { seen: 'Pending', actedAt: new Date().toISOString(), note: 'blocked' },
      deps()
    );
};
const SENT = () => ({ sentAt: new Date().toISOString(), id: 'mail-1' });
/** Presses a step as a careful person would: everything ticked, every notice answered. */
async function press(ref: string, stepId: string, over: Partial<StepInput> = {}) {
  const v = await view(ref);
  const step = v.steps.find((s) => s.id === stepId);
  return pressStep(
    ref,
    {
      stepId,
      seen: v.seen,
      ticks: step?.checklist.map((i) => i.id),
      notices: Object.fromEntries((step?.notices ?? []).map((n) => [n.key, SENT()])),
      ...(step?.copies ? { copies: { none: true } } : {}),
      ...(step?.picks === 'pick' ? { decision: 'rejected' as const, reason: 'why' } : {}),
      ...over,
    },
    deps()
  );
}
const decide = async (ref: string, decision: CaseDecision, over = {}) =>
  decideCase(ref, { decision, reason: 'why', seen: (await view(ref)).seen, ...over }, deps());
const tick = async (now: string) => {
  const sent: string[] = [];
  await caseTick({
    db,
    alert: async (_subject, text) => sent.push(text),
    filingAlert: async () => undefined,
    infoAlert: async (_subject, text) => sent.push(text),
    heartbeat: { read: async () => null, write: async () => undefined },
    now: () => new Date(now),
  });
  return sent.join('\n');
};
/** Refused with this message, and no event was written. */
async function refused(run: () => Promise<unknown>, message: RegExp) {
  const before = await events();
  await expect(run()).rejects.toThrow(message);
  expect(await events()).toBe(before);
}

describe('steps', () => {
  it.each([
    ['dmca-notice', ['remove', 'close'], 'closed', 'removed'],
    ['dmca-notice', ['request-info', 'remove-after-info', 'close'], 'closed', 'removed'],
    ['dmca-notice', ['escalate', 'reject'], 'rejected', 'rejected'],
    ['dmca-counter-notice', ['reject'], 'rejected', 'rejected'],
    ['intimate-image-removal', ['remove'], 'removed', 'removed'],
    ['intimate-image-removal', ['request-info', 'decline-after-info'], 'declined', 'rejected'],
    ['likeness-claim', ['remove'], 'removed', 'removed'],
    ['likeness-claim', ['decline'], 'declined', 'rejected'],
    ['content-removal', ['remove'], 'removed', 'removed'],
    ['content-removal', ['decline'], 'declined', 'rejected'],
  ])('takes a %s case through %j', async (key, steps, state, decision) => {
    const ref = await file(key);
    if (steps.some((s) => s.startsWith('remove'))) await takeDown(ref);
    for (const s of steps) await press(ref, s);
    expect(await record(ref)).toMatchObject({ state, decision, decided_at: expect.any(Date) });
  });

  it('offers no reroute on any form', async () => {
    for (const d of definitions) {
      const steps = (await view(await file(d.key))).steps;
      expect(steps.length).toBeGreaterThan(0);
      expect(steps.filter((s) => s.id.startsWith('reroute'))).toEqual([]);
    }
  });

  it('refuses a removal step while an item is not Removed, is live again, or a tick is missing', async () => {
    const ref = await file('dmca-notice', [1, 2]);
    await takeDown(ref, 1);
    await refused(() => press(ref, 'remove'), /Not recorded Removed yet/);
    await pg.query(`UPDATE case_target SET state = 'Pending'`);
    await takeDown(ref);
    site[2] = 'up';
    await refused(() => press(ref, 'remove'), /live on the site now/);
    await refused(() => decide(ref, 'removed'), /live on the site now/);
    site = {};
    await refused(() => press(ref, 'remove', { ticks: [] }), /Not ticked/);
    await press(ref, 'remove');
    expect((await record(ref)).state).toBe('removed');
  });

  it('refuses a page older than a colleague, or than what the claimant added', async () => {
    const ref = await file('dmca-notice');
    const { seen } = await view(ref);
    await press(ref, 'escalate');
    await refused(() => press(ref, 'escalate', { seen }), /changed after you opened/);
    const { id } = await record(ref);
    const { seen: before } = await view(ref);
    await pg.query(`INSERT INTO case_event (case_id, type) VALUES ($1, 'label_saved')`, [id]);
    expect((await view(ref)).seen).toBe(before);
    await pg.query(
      `INSERT INTO case_event (case_id, type, data) VALUES ($1, 'info-added', '{"partyId":1}')`,
      [id]
    );
    await refused(() => decide(ref, 'rejected', { seen: before }), /changed after you opened/);
  });

  it('needs the sent time for a step that says a notice went out, and an answer to end a case', async () => {
    const ref = await file('dmca-notice');
    await refused(() => press(ref, 'request-info', { notices: {} }), /after the notice went out/);
    await takeDown(ref);
    await press(ref, 'remove', { notices: {} });
    expect(await owed(ref)).toHaveLength(2);
    await refused(() => press(ref, 'close', { notices: {} }), /why it isn't sent yet/);
    const { notices } = (await view(ref)).steps[0];
    await press(ref, 'close', {
      notices: Object.fromEntries(notices.map((n) => [n.key, { reason: 'no address' }])),
    });
    // A reason lets the case close; the notice is still owed.
    expect(await owed(ref)).toHaveLength(2);
  });
});

describe('steps and the live site', () => {
  it('records a step that claims nothing about the items when the site cannot be read', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    siteReadable = false;
    await press(ref, 'escalate');
    await refused(() => press(ref, 'remove'), /Couldn't read the items/);
  });

  it('keeps on the step only the answers it asked for, about its own items', async () => {
    const ref = await file('dmca-notice');
    await press(ref, 'escalate', {
      ticks: ['made-up'],
      unreadable: { 999: 'x' },
      copies: { none: true },
    });
    const { rows } = await pg.query<{ data: object }>(
      `SELECT data FROM case_event WHERE type = 'step'`
    );
    expect(rows[0].data).toMatchObject({ ticks: [] });
    expect(rows[0].data).not.toHaveProperty('unreadable');
    expect(rows[0].data).not.toHaveProperty('copies');
  });
});

describe('clocks', () => {
  it('stops at the removal step; without it the same case alerts', async () => {
    const [done, open] = [await file('dmca-notice', [1]), await file('dmca-notice', [2])];
    await takeDown(done);
    await press(done, 'remove');
    const text = await tick(later(49));
    expect(text).toContain(open);
    expect(text).not.toContain(done);
  });

  it('alerts again on the same deadline after an undo, with the right words', async () => {
    const ref = await file('dmca-notice');
    expect(await tick(later(49))).toContain(ref);
    expect(await tick(later(49.5))).toBe('');
    await takeDown(ref);
    const { eventId } = await press(ref, 'remove');
    expect(await tick(later(50))).toBe('');
    await undoStep(ref, { eventId, reason: 'still up' }, deps());
    expect((await record(ref)).due_at).toEqual(new Date(later(48)));
    expect(await tick(later(51))).toMatch(new RegExp(`${ref}.*past its deadline.*3h ago`));
    expect(await tick(later(52))).toBe('');
  });

  it('alerts again after Decide then Reopen, and not after an escalation is undone', async () => {
    const [decided, escalated] = [await file('dmca-notice', [1]), await file('dmca-notice', [2])];
    await tick(later(49));
    await decide(decided, 'rejected');
    await reopenCase(decided, 'wrong', deps());
    const { eventId } = await press(escalated, 'escalate');
    await undoStep(escalated, { eventId, reason: 'x' }, deps());
    const text = await tick(later(50));
    expect(text).toContain(decided);
    expect(text).not.toContain(escalated);
  });

  it('runs again when a Decision, a step, a Reopen and an undo end open', async () => {
    const ref = await file('dmca-notice');
    await decide(ref, 'rejected');
    const { eventId } = await press(ref, 'reject');
    await expect(undoStep(ref, { eventId, reason: 'x' }, deps())).rejects.toThrow(
      /Reopen it first/
    );
    expect(await reopenCase(ref, 'x', deps())).toMatchObject({ partyEnded: true });
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    expect(await record(ref)).toMatchObject({ decided_at: null, state: 'received' });
    expect(await tick(later(49))).toContain(ref);
  });

  it('holds a likeness case to 48 hours from receipt while it is treated as an intimate image', async () => {
    const ref = await file('likeness-claim');
    expect((await record(ref)).due_at).toEqual(new Date(later(60)));
    await treatAsIntimate(ref, { on: true }, deps());
    expect((await record(ref)).due_at).toEqual(new Date(later(48)));
    expect(await tick(later(49))).toContain(ref);
    await takeDown(ref);
    await refused(() => press(ref, 'remove', { copies: undefined }), /identical copies/);
    await refused(() => decide(ref, 'restricted'), /never right/);
    await treatAsIntimate(ref, { on: false, reason: 'not intimate' }, deps());
    expect((await record(ref)).due_at).toEqual(new Date(later(60)));
  });
});

it('decides an imported case while the live site cannot be read, but not a filed one', async () => {
  const [imported, filed] = [await file('dmca-notice', [1]), await file('dmca-notice', [2])];
  await pg.query(`UPDATE case_record SET source = 'import' WHERE public_ref = $1`, [imported]);
  siteReadable = false;
  await refused(() => decide(filed, 'removed'), /Couldn't read the items/);
  await decideCase(imported, { decision: 'removed' }, deps());
  expect((await record(imported)).decision).toBe('removed');
});

describe('the uploader notice', () => {
  const overdueNotices = async (ref: string) =>
    (await view(ref)).owed
      .filter((o) => o.overdueAt && new Date(o.overdueAt) <= new Date())
      .map((o) => o.label);

  it('is overdue one business day after the content came down, until it is settled', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    await press(ref, 'remove', { notices: {} });
    at(later(24));
    expect(await overdueNotices(ref)).toEqual([]);
    at(later(25));
    expect(await overdueNotices(ref)).toEqual([expect.stringContaining('to-uploader-removed')]);
    const item = (await view(ref)).owed.find((o) => o.overdueAt)!;
    const { sentAt, id } = SENT();
    await settleOwed(ref, { owed: item.id, doneAt: sentAt, id }, deps());
    expect(await overdueNotices(ref)).toEqual([]);
  });

  it('is owed when a rejection records that some items came down', async () => {
    const ref = await file('dmca-notice', [1, 2]);
    await takeDown(ref, 1);
    const [, second] = await targetsOf(ref);
    const over = { decision: 'partial' as const, notAccepted: [second.id] };
    await refused(() => press(ref, 'reject', over), /to-uploader-removed/);
    const step = (await view(ref)).steps.find((s) => s.id === 'reject')!;
    const asked = [...step.notices, ...step.removalNotices];
    await press(ref, 'reject', {
      ...over,
      notices: Object.fromEntries(asked.map((n) => [n.key, { reason: 'later' }])),
    });
    expect(await owed(ref)).toContainEqual(expect.stringContaining('to-uploader-removed'));
  });

  it('is owed once when the Decision comes before the removal step', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    await decide(ref, 'removed');
    await press(ref, 'remove', { notices: {} });
    const uploader = (await owed(ref)).filter((l) => l.includes('to-uploader-removed'));
    expect(uploader).toHaveLength(1);
  });

  it('stays owed when that Decision is reopened, until the removal step is undone', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    await decide(ref, 'removed');
    const { eventId } = await press(ref, 'remove', { notices: {} });
    await reopenCase(ref, 'x', deps());
    const uploader = async () => (await owed(ref)).filter((l) => l.includes('to-uploader-removed'));
    expect(await uploader()).toEqual([expect.stringMatching(/^Send the/)]);
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    expect(await uploader()).toEqual([]);
  });

  it('asks for a correction only once the removal step is undone too', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    await decide(ref, 'removed');
    const { eventId } = await press(ref, 'remove', { notices: {} });
    const item = (await view(ref)).owed.find((o) => o.label.includes('to-uploader-removed'))!;
    const { sentAt, id } = SENT();
    await settleOwed(ref, { owed: item.id, doneAt: sentAt, id }, deps());
    await reopenCase(ref, 'x', deps());
    const about = async () => (await owed(ref)).filter((l) => l.includes('to-uploader-removed'));
    expect(await about()).toEqual([]);
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    expect(await about()).toEqual([expect.stringMatching(/^Send a correction/)]);
  });
});

describe('the intimate-image mark', () => {
  it('repeats no alert when it is first taken off', async () => {
    const ref = await file('likeness-claim');
    expect(await tick(later(73))).toContain(ref);
    await treatAsIntimate(ref, { on: true }, deps());
    expect(await tick(later(74))).toContain(ref);
    await treatAsIntimate(ref, { on: false, reason: 'x' }, deps());
    expect(await tick(later(75))).toBe('');
  });
});

describe('information sent after a Decision', () => {
  it('alerts again at 60 minutes, not at 59', async () => {
    const ref = await file('dmca-notice');
    const { id } = await record(ref);
    await decide(ref, 'rejected');
    const add = (time: string) =>
      pg.query(
        `INSERT INTO case_event (case_id, at, type, data) VALUES ($1, $2, 'info-added', '{"partyId":1}')`,
        [id, time]
      );
    await add(later(2));
    expect(await tick(later(2))).toContain('sent after its Decision');
    await add(later(2.5));
    expect(await tick(later(2 + 59 / 60))).toBe('');
    expect(await tick(later(3))).toContain('sent after its Decision');
  });
});

describe('the list', () => {
  it('puts a finished case last, and one that still owes a notice before it', async () => {
    const [finished, owing, open] = [
      await file('dmca-notice', [1]),
      await file('dmca-notice', [2]),
      await file('content-removal', [3]),
    ];
    for (const ref of [finished, owing]) await decide(ref, 'rejected');
    const [item] = (await view(finished)).owed;
    await settleOwed(finished, { owed: item.id, reason: 'told by phone' }, deps());
    const refs = (await listFiledCases({ db })).map((c) => c.publicRef);
    expect(refs).toEqual([owing, open, finished]);
  });
});

describe('Decisions', () => {
  it('sends the key API to the page for what only the page asks', async () => {
    const [intimate, dmca] = [
      await file('intimate-image-removal', [1]),
      await file('dmca-notice', [2]),
    ];
    await takeDown(intimate);
    await takeDown(dmca);
    const byKey = async (ref: string, decision: CaseDecision) =>
      decideCase(
        ref,
        { decision, reason: 'why', seen: (await view(ref)).seen },
        { ...deps(), via: 'api' }
      );
    await refused(() => byKey(intimate, 'removed'), /on the case page/);
    await refused(() => byKey(dmca, 'partial'), /on the case page/);
    await byKey(dmca, 'removed');
    expect((await record(dmca)).decision).toBe('removed');
  });

  it('refuses Restricted while an item recorded Removed is live again', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    site[1] = 'up';
    await refused(() => decide(ref, 'restricted'), /live on the site now/);
    site = {};
    await decide(ref, 'restricted');
    expect((await record(ref)).decision).toBe('restricted');
  });

  it('lets a Decline on an intimate-image case record Removed once copies are answered', async () => {
    const ref = await file('intimate-image-removal');
    await takeDown(ref);
    await refused(() => press(ref, 'decline', { decision: 'removed' }), /identical copies/);
    await press(ref, 'decline', { decision: 'removed', copies: { none: true } });
    expect((await record(ref)).decision).toBe('removed');
  });

  it('Partly removed marks the rest not accepted, and Reopen puts them back', async () => {
    const ref = await file('dmca-notice', [1, 2]);
    await refused(() => decide(ref, 'partial'), /at least one item/);
    await takeDown(ref, 1);
    const [, second] = await targetsOf(ref);
    await refused(() => decide(ref, 'removed'), /Not recorded Removed yet/);
    await refused(() => decide(ref, 'partial'), /not accepted/);
    await refused(() => decide(ref, 'rejected', { reason: ' ' }), /Give a reason/);
    await decide(ref, 'partial', { notAccepted: [second.id] });
    expect((await targetsOf(ref)).map((t) => t.state)).toEqual(['Removed', 'Kept']);
    expect(await owed(ref)).toHaveLength(2);
    await reopenCase(ref, 'x', deps());
    expect((await targetsOf(ref)).map((t) => t.state)).toEqual(['Removed', 'Pending']);
    expect(await owed(ref)).toEqual([]);
  });

  it('keeps a removal from being cleared under a step or a Decision that relies on it', async () => {
    const ref = await file('dmca-notice');
    await takeDown(ref);
    const [t] = await targetsOf(ref);
    const { eventId } = await press(ref, 'remove');
    const clear = () => clearTargetRemoval(ref, t.id, { reason: 'x' }, deps());
    await expect(clear()).rejects.toThrow(/Undo the step/);
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    await decide(ref, 'removed');
    await expect(clear()).rejects.toThrow(/Reopen the case/);
    await reopenCase(ref, 'x', deps());
    await clear();
    expect((await targetsOf(ref))[0].state).toBe('Pending');
  });

  it('a Decision a step made is taken back by undoing the step, which asks for a correction', async () => {
    const ref = await file('likeness-claim');
    const { eventId } = await press(ref, 'decline');
    await expect(reopenCase(ref, 'x', deps())).rejects.toThrow(/Undo the step/);
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    expect(await record(ref)).toMatchObject({
      decision: null,
      decided_at: null,
      state: 'received',
    });
    const list = (await view(ref)).owed;
    expect(list.map((o) => o.label)).toEqual([expect.stringMatching(/^Send a correction/)]);
    await settleOwed(ref, { owed: list[0].id, reason: 'told them by phone' }, deps());
    expect(await owed(ref)).toEqual([]);
  });
});

describe('counter-notices', () => {
  // Business day 11 opens at midnight Pacific on December 16th.
  const DAY_11 = '2026-12-16T18:00:00Z';
  const restored = async (ref: string, entry: object, day = DAY_11) => ({
    lawsuitCheck: { answer: 'no' as const, at: day },
    restored: Object.fromEntries((await targetsOf(ref)).map((t) => [t.id, entry])) as never,
  });
  const forwarded = async (items = [1]) => {
    const ref = await file('dmca-counter-notice', items);
    await press(ref, 'forward');
    return ref;
  };

  it('is due in one business day until forwarded, then in fourteen', async () => {
    const [ref, late] = [await forwarded([1]), await file('dmca-counter-notice', [2])];
    const text = await tick('2026-12-02T19:00:00Z');
    expect(text).toContain(late);
    expect(text).not.toContain(ref);
    expect((await record(ref)).due_at).toEqual(new Date('2026-12-21T18:00:00Z'));
  });

  it('opens Restored on business day 11 and needs a same-day lawsuit check and a restored item', async () => {
    const ref = await forwarded([1, 2]);
    site = { 1: 'up', 2: 'up' };
    at('2026-12-15T20:00:00Z');
    const early = '2026-12-15T20:00:00Z';
    await refused(
      async () => press(ref, 'restore', await restored(ref, { restoredAt: early }, early)),
      /opens at/
    );
    at(DAY_11);
    const good = await restored(ref, { restoredAt: DAY_11 });
    await refused(() => press(ref, 'restore', { ...good, lawsuitCheck: undefined }), /Legal must/);
    await refused(
      () => press(ref, 'restore', { ...good, lawsuitCheck: { answer: 'no', at: early } }),
      /same Pacific day/
    );
    await refused(() => press(ref, 'restore', { ...good, restored: {} }), /Say how item/);
    site[2] = 'down';
    await refused(() => press(ref, 'restore', good), /still down/);
    site[2] = 'up';
    await press(ref, 'restore', good);
    expect(await record(ref)).toMatchObject({ state: 'restored', decision: null });
  });

  it('refuses a gone file that is live, or with a part of the exception missing', async () => {
    const ref = await forwarded();
    at(DAY_11);
    const gone = {
      fileGone: true,
      messageAt: DAY_11,
      messageId: 'mail-2',
      reason: 'deleted after 7 days',
      uploadAllowed: true,
    };
    for (const part of ['messageAt', 'messageId', 'reason', 'uploadAllowed']) {
      const entry = await restored(ref, { ...gone, [part]: undefined });
      await expect(press(ref, 'restore', entry)).rejects.toThrow();
    }
    site[1] = 'up';
    await refused(async () => press(ref, 'restore', await restored(ref, gone)), /not gone/);
    site = {};
    await press(ref, 'restore', await restored(ref, gone));
    expect((await record(ref)).state).toBe('restored');
  });

  it('a lawsuit stops the restore clock until it is undone, and leads to Kept down', async () => {
    const [ref, control] = [await forwarded([1]), await forwarded([2])];
    await refused(() => press(ref, 'record-suit'), /lawsuit email/);
    const { eventId } = await press(ref, 'record-suit', { suit: SENT() });
    expect((await record(ref)).due_at).toBeNull();
    const text = await tick('2026-12-22T00:00:00Z');
    expect(text).toContain(control);
    expect(text).not.toContain(ref);
    await undoStep(ref, { eventId, reason: 'x' }, deps());
    expect(await tick('2026-12-22T01:00:00Z')).toContain(ref);
    await press(ref, 'record-suit', { suit: SENT() });
    site[1] = 'up';
    await refused(() => press(ref, 'keep-down'), /Take it down first/);
    site = {};
    await press(ref, 'keep-down');
    expect(await record(ref)).toMatchObject({ state: 'kept-down', decision: null });
  });

  it('after Restored is undone, a lawsuit ends in Kept down only once the item is down again', async () => {
    const ref = await forwarded();
    site[1] = 'up';
    at(DAY_11);
    const { eventId } = await press(ref, 'restore', await restored(ref, { restoredAt: DAY_11 }));
    await undoStep(ref, { eventId, reason: 'lawsuit found' }, deps());
    expect(await owed(ref)).toContainEqual(expect.stringMatching(/^Take the content down again/));
    await press(ref, 'record-suit', { suit: SENT() });
    await refused(() => press(ref, 'keep-down'), /Take it down first/);
    site = {};
    await press(ref, 'keep-down');
    expect((await record(ref)).state).toBe('kept-down');
  });

  it('does not take an item its owner has hidden as restored without a reason', async () => {
    const ref = await forwarded();
    site[1] = 'up';
    ownerStatus[1] = 'Unpublished';
    at(DAY_11);
    const entry = { restoredAt: DAY_11 };
    await refused(async () => press(ref, 'restore', await restored(ref, entry)), /not visible/);
    await press(ref, 'restore', await restored(ref, { ...entry, reason: 'the owner hid it' }));
    expect((await record(ref)).state).toBe('restored');
  });

  it('once forwarded, only Withdrawn can be decided', async () => {
    const ref = await forwarded();
    for (const d of ['removed', 'partial', 'restricted', 'rejected', 'not_actionable'] as const)
      await refused(() => decide(ref, d), /counter-notice/i);
    await decide(ref, 'withdrawn');
    expect((await record(ref)).decision).toBe('withdrawn');
  });
});

describe('the revert script', () => {
  const revert = () => db.transaction().execute((tx) => revertSteps(tx, { actorId: MOD }));
  const plusSecond = (iso: string) => new Date(new Date(iso).getTime() + 1000);
  /** What Reopen does in the code before steps, on a case whose state is not a closed one. */
  const oldReopen = (ref: string) =>
    pg.query(
      'UPDATE case_record SET decision = NULL, decided_at = NULL WHERE public_ref = $1 AND decision IS NOT NULL',
      [ref]
    );

  it('puts a decided case back to its state before the steps, and its old deadline alerts again', async () => {
    const [ref, control] = [await file('likeness-claim', [1]), await file('likeness-claim', [2])];
    const first = await tick(later(61));
    expect(first).toContain(ref);
    expect(first).toContain(control);
    for (const r of [ref, control]) {
      await takeDown(r);
      await press(r, 'remove');
    }
    const [line] = await revert();
    expect(line).toMatchObject({ publicRef: ref, outcome: 'prepared', state: 'received' });
    expect(await record(ref)).toMatchObject({
      state: 'received',
      decision: 'removed',
      due_at: plusSecond(later(60)),
    });
    await oldReopen(ref);
    await oldReopen(control);
    await pg.query('UPDATE case_record SET due_at = $1 WHERE public_ref = $2', [
      later(60),
      control,
    ]);
    const again = await tick(later(62));
    expect(again).toContain(ref);
    expect(again).not.toContain(control);
  });

  it('keeps the 48 hours of a decided case treated as an intimate image', async () => {
    const ref = await file('likeness-claim');
    await treatAsIntimate(ref, { on: true }, deps());
    await takeDown(ref);
    await press(ref, 'remove');
    await revert();
    expect((await record(ref)).due_at).toEqual(plusSecond(later(48)));
  });

  it('lists cases without a Decision for a person and changes nothing on them', async () => {
    const [stepped, marked] = [await file('dmca-notice', [1]), await file('likeness-claim', [2])];
    await takeDown(stepped);
    await press(stepped, 'remove', { notices: {} });
    await treatAsIntimate(marked, { on: true }, deps());
    await file('dmca-notice', [3]);
    const before = [await record(stepped), await record(marked), await events()];
    const lines = await revert();
    expect(lines).toMatchObject([
      { publicRef: stepped, outcome: 'person', state: 'removed' },
      { publicRef: marked, outcome: 'person', dueAt: later(48) },
    ]);
    expect(lines[0].owed).toContainEqual(expect.stringContaining('to-uploader-removed'));
    expect([await record(stepped), await record(marked), await events()]).toEqual(before);
  });

  it('leaves the state alone when something else moved the case after its last step', async () => {
    const ref = await file('likeness-claim');
    await takeDown(ref);
    await press(ref, 'remove');
    await pg.query(`UPDATE case_record SET state = 'withdrawn' WHERE public_ref = $1`, [ref]);
    expect(await revert()).toMatchObject([{ publicRef: ref, outcome: 'person' }]);
    expect((await record(ref)).state).toBe('withdrawn');
  });

  it('puts items a Decision marked not accepted back to Pending', async () => {
    const ref = await file('dmca-notice', [1, 2]);
    await takeDown(ref, 1);
    const [, second] = await targetsOf(ref);
    await decide(ref, 'partial', { notAccepted: [second.id] });
    expect((await targetsOf(ref))[1].state).toBe('Kept');
    expect(await revert()).toMatchObject([{ publicRef: ref, unkept: 1, state: 'received' }]);
    expect((await targetsOf(ref)).map((t) => t.state)).toEqual(['Removed', 'Pending']);
  });

  it('writes nothing on a second run, and Reopen works if steps come back', async () => {
    const ref = await file('likeness-claim');
    await takeDown(ref);
    await press(ref, 'remove');
    await revert();
    const after = [await record(ref), await events()];
    await revert();
    expect([await record(ref), await events()]).toEqual(after);
    await reopenCase(ref, 'x', deps());
    expect(await record(ref)).toMatchObject({ state: 'received', decision: null });
  });
});
