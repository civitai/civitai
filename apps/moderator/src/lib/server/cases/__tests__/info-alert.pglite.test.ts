import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { mintAccessToken } from '@civitai/db-queries/access-token';
import type { DB } from '@civitai/db-schema/kysely';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import definitions from './step-definitions.json';

vi.mock('../../db', () => ({ dbRead: {}, dbWrite: {} }));
vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
vi.mock('../../clickhouse', () => ({ getClickhouse: () => ({}) }));
const { fileIntakeCase } = await import('../intake');
const { casePartyAction } = await import('../case-party');
const { reviewLateInfo } = await import('../case-decide');
const { caseTick } = await import('../case-tick');
const { loadCaseDetail } = await import('../case-detail');
const { listFiledCases } = await import('../cases.service');

type Mail = { subject: string; text: string; copyLegal: boolean };
type Filed = { publicRef: string; caseId: number; token: string };

const HOUR = 3_600_000;
// Inside the party link's life, which is checked against the real clock.
const START = Date.now() - HOUR;
const at = (hours: number) => new Date(START + hours * HOUR).toISOString();

let pg: PGlite;
let db: CasesDb;
let mainDb: Kysely<DB>;
/** Emails about what parties sent, apart from the clock emails a state move can cause. */
let mails: Mail[];
let clockMails: string[];

beforeEach(async () => {
  mails = [];
  clockMails = [];
  ({ pg, db } = await casesPglite());
  for (const d of definitions) {
    const row = await pg.query<{ id: number }>(
      'INSERT INTO process_definition (key, enabled) VALUES ($1, true) RETURNING id',
      [d.key]
    );
    await pg.query(
      'INSERT INTO process_definition_version (definition_id, definition, created_by_id) VALUES ($1, $2, 1)',
      [row.rows[0].id, JSON.stringify(d)]
    );
  }
  const main = await freshPglite();
  await main.exec(`CREATE TABLE "AccessToken" (
    id serial PRIMARY KEY, "resourceType" text NOT NULL, "resourceId" integer NOT NULL,
    "tokenHash" text NOT NULL UNIQUE, "createdById" integer NOT NULL,
    "createdAt" timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" timestamp(3) NOT NULL, "revokedAt" timestamp(3));`);
  mainDb = new Kysely<DB>({ dialect: pgliteDialect(main) });
});

async function file(key: string, state?: string): Promise<Filed> {
  const { rows } = await pg.query<{ id: number }>(
    'SELECT v.id FROM process_definition_version v JOIN process_definition d ON d.id = v.definition_id WHERE d.key = $1',
    [key]
  );
  const c = await fileIntakeCase(
    {
      definition: processDefinitionSchema.parse(definitions.find((d) => d.key === key)),
      versionId: Number(rows[0].id),
      values: { urls: ['https://civitai.com/images/1'], email: 'someone@example.com' },
      receivedAt: new Date(START),
    },
    { db }
  );
  await pg.query(
    'UPDATE case_record SET due_at = NULL, warn_at = NULL, restore_earliest_at = NULL, restore_latest_at = NULL, state = COALESCE($2, state) WHERE public_ref = $1',
    [c.publicRef, state ?? null]
  );
  // The person who files a counter-notice is not its claimant, and only the claimant acts on it.
  await pg.query("UPDATE case_party SET role = 'claimant' WHERE id = $1", [c.partyId]);
  const token = await mintAccessToken(mainDb, {
    resourceType: 'CaseParty',
    resourceId: c.partyId,
    createdById: -1,
    expiresAt: new Date(Date.now() + 30 * 24 * HOUR),
  });
  return { publicRef: c.publicRef, caseId: Number(c.caseId), token };
}

const act = (c: Filed, actionId: string, hours: number, values: Record<string, string[]> = {}) =>
  casePartyAction(
    {
      publicRef: c.publicRef,
      token: c.token,
      ip: '203.0.113.9',
      submissionId: crypto.randomUUID(),
      actionId,
      values,
    },
    { db, mainDb, rateLimit: () => undefined, now: () => new Date(at(hours)) }
  );
let item = 100;
const add = (c: Filed, hours: number) =>
  act(c, 'add-info', hours, { urls: [`https://civitai.com/images/${++item}`] });

const tick = (hours: number, fails: (m: Mail) => boolean = () => false) =>
  caseTick({
    db,
    now: () => new Date(at(hours)),
    alert: async (_subject, text) => void clockMails.push(text),
    filingAlert: async () => undefined,
    infoAlert: async (subject, text, { copyLegal }) => {
      const mail = { subject, text, copyLegal };
      if (fails(mail)) throw new Error('mail down');
      mails.push(mail);
    },
    heartbeat: { read: async () => null, write: async () => undefined },
  });
const seen = async (c: Filed) =>
  (await loadCaseDetail(c.publicRef, { pii: false, actorId: 42, via: 'page', db }))!
    .lateInfoEventId;
const review = async (c: Filed) =>
  reviewLateInfo(c.publicRef, { seen: (await seen(c))! }, { actorId: 42, db });
const listed = async (c: Filed) =>
  (await listFiledCases({ db })).find((r) => r.publicRef === c.publicRef)!;

describe('information a party adds to an open case', () => {
  it('sends no clock email for late information the version before recorded as a clock', async () => {
    const c = await file('dmca-notice');
    await pg.query(
      "INSERT INTO case_event (case_id, type, threshold, data) VALUES ($1, 'clock', $2, $3)",
      [c.caseId, `late-info@${at(0)}`, JSON.stringify({ at: at(0), owed: true })]
    );
    await tick(1);
    expect(clockMails).toEqual([]);
  });

  it.each([
    ['dmca-notice', undefined, 'add-info', false],
    ['dmca-notice', 'info-requested', 'add-info', false],
    ['intimate-image-removal', undefined, 'add-info', true],
    ['intimate-image-removal', 'info-requested', 'add-info', true],
    ['dmca-counter-notice', 'forwarded', 'report-suit', true],
  ])(
    'sends exactly one alert: %s in %s, %s, Legal copied %s',
    async (key, state, id, copyLegal) => {
      const c = await file(key, state);
      expect(await tick(0)).toMatchObject({ alerted: 0 });
      await act(c, id, 1, id === 'add-info' ? { urls: ['https://civitai.com/images/9'] } : {});
      expect(await tick(1.25)).toMatchObject({ alerted: 1, unsent: 0 });
      expect(await tick(1.5)).toMatchObject({ alerted: 0 });
      await tick(20);
      expect(mails).toHaveLength(1);
      expect(mails[0]).toMatchObject({
        copyLegal,
        text: expect.stringContaining(`${c.publicRef} (${key}): 1 entry from a party. `),
      });
      expect(mails[0].text).toContain(`Earliest received ${at(1)}`);
    }
  );

  it('carries nothing the person wrote', async () => {
    const c = await file('intimate-image-removal');
    await act(c, 'add-info', 1, { urls: ['https://civitai.com/images/777?note=SECRET-WORDS'] });
    // A field the current forms don't have: whatever an entry holds stays out.
    await pg.query(
      `INSERT INTO case_event (case_id, at, type, data) VALUES ($1, $2, 'info-added', $3)`,
      [c.caseId, at(1), JSON.stringify({ partyId: 1, values: { message: 'SECRET-WORDS' } })]
    );
    await tick(1.25);
    await tick(26);
    expect(mails).toHaveLength(2);
    const words = JSON.stringify(mails);
    expect(words).not.toMatch(/SECRET|777|images|civitai\.com|example\.com/);
    // Everything but the case, its form, counts and times is fixed text.
    expect(mails[0].text).toBe(
      `${c.publicRef} (intimate-image-removal): 2 entries from a party. Earliest received ${at(
        1
      )}. Possible second deadline: ${at(49)}. The case tool will not remind you.\n` +
        'Read it on the case page, and mark it reviewed there if nobody has.'
    );
  });

  it('holds entries inside the hour, then sends their number and the earliest time', async () => {
    const c = await file('dmca-notice');
    await add(c, 1);
    await tick(1);
    // Stored out of time order: the later id carries the earlier time.
    await add(c, 1.6);
    await add(c, 1.5);
    expect(await tick(1.99)).toMatchObject({ alerted: 0 });
    expect(await tick(2)).toMatchObject({ alerted: 1 });
    expect(mails[1].text).toContain(`2 entries from a party. Earliest received ${at(1.5)}`);
    expect(await tick(3)).toMatchObject({ alerted: 0 });
  });

  it('lists intimate-image cases first', async () => {
    const [suit, image] = [
      await file('dmca-counter-notice', 'forwarded'),
      await file('intimate-image-removal'),
    ];
    await act(suit, 'report-suit', 1);
    await add(image, 1);
    await tick(1.25);
    expect(mails).toHaveLength(1);
    const lines = mails[0].text.split('\n');
    expect(lines[0]).toContain(image.publicRef);
    expect(lines[1]).toContain(suit.publicRef);
    expect(lines[1]).not.toContain('deadline');
  });

  it('retries a failed send, and shows it on the case list until it goes', async () => {
    const [image, notice] = [await file('intimate-image-removal'), await file('dmca-notice')];
    await add(image, 1);
    await add(notice, 1);
    // One email failing holds back neither the other nor its own next try.
    expect(await tick(1.25, (m) => m.copyLegal)).toMatchObject({ alerted: 1, unsent: 1 });
    expect(await tick(1.5, (m) => m.copyLegal)).toMatchObject({ alerted: 0, unsent: 1 });
    expect((await listed(image)).infoAlertUnsent).toBe(true);
    expect((await listed(notice)).infoAlertUnsent).toBe(false);
    const unsent = await pg.query("SELECT 1 FROM case_event WHERE type = 'info-alert-unsent'");
    expect(unsent.rows).toHaveLength(1);

    await add(image, 1.6);
    expect(await tick(1.75)).toMatchObject({ alerted: 1, unsent: 0 });
    expect(mails.at(-1)!.text).toContain(`2 entries from a party. Earliest received ${at(1)}`);
    expect((await listed(image)).infoAlertUnsent).toBe(false);
  });

  it('skips test and imported cases', async () => {
    const cases = [await file('dmca-notice'), await file('dmca-notice'), await file('dmca-notice')];
    for (const c of cases) await add(c, 1);
    await pg.query('UPDATE case_record SET is_test = true WHERE id = $1', [cases[0].caseId]);
    await pg.query("UPDATE case_record SET import_batch_id = 'b1' WHERE id = $1", [
      cases[1].caseId,
    ]);
    expect(await tick(1.25)).toMatchObject({ alerted: 1 });
    expect(mails[0].text).toContain(cases[2].publicRef);
  });

  it('holds back no clock alert when recording it hits a database error', async () => {
    const c = await file('dmca-notice');
    await add(c, 1);
    await pg.query('UPDATE case_record SET due_at = $1, warn_at = NULL WHERE public_ref = $2', [
      at(1),
      c.publicRef,
    ]);
    await pg.query(
      "ALTER TABLE case_event ADD CONSTRAINT no_mark CHECK (type <> 'info-alerted') NOT VALID"
    );
    await expect(tick(1.25)).rejects.toThrow('no_mark');
    expect(clockMails.join()).toContain('past its deadline');
  });
});

describe('marking it reviewed', () => {
  it('clears an open case, and only what was there when the page was opened', async () => {
    const c = await file('intimate-image-removal');
    await add(c, 1);
    const opened = (await seen(c))!;
    expect((await listed(c)).lateInfo).toBe(true);
    await add(c, 2);
    await expect(
      reviewLateInfo(c.publicRef, { seen: opened }, { actorId: 42, db })
    ).rejects.toMatchObject({ status: 409 });
    expect(await tick(2)).toMatchObject({ alerted: 1 });

    await review(c);
    expect((await listed(c)).lateInfo).toBe(false);
    await add(c, 4);
    expect(await tick(4)).toMatchObject({ alerted: 1 });
    expect(mails[1].text).toContain(`1 entry from a party. Earliest received ${at(4)}`);
  });

  it('does not stop the first email, which Legal may be copied on', async () => {
    const c = await file('dmca-counter-notice', 'forwarded');
    await act(c, 'report-suit', 1);
    await review(c);
    expect(await tick(1.25, () => true)).toMatchObject({ unsent: 1 });
    expect((await listed(c)).infoAlertUnsent).toBe(true);
    await tick(1.5);
    await tick(3);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({
      copyLegal: true,
      text: expect.stringContaining(c.publicRef),
    });
    expect((await listed(c)).infoAlertUnsent).toBe(false);
  });

  it('emails an entry stored without the owed mark only while it is unread', async () => {
    const [unread, read] = [await file('dmca-notice'), await file('dmca-notice')];
    for (const c of [unread, read]) await add(c, 1);
    await pg.query("UPDATE case_event SET data = data - 'alertOwed'");
    await review(read);
    await tick(1.25);
    expect(mails[0].text).toContain(unread.publicRef);
    expect(mails[0].text).not.toContain(read.publicRef);
  });

  it('is not done by another step on the case', async () => {
    const c = await file('dmca-notice');
    await add(c, 1);
    await pg.query("INSERT INTO case_event (case_id, actor_id, type) VALUES ($1, 42, 'step')", [
      c.caseId,
    ]);
    expect(await tick(1.25)).toMatchObject({ alerted: 1 });
  });
});

describe('the second alert, 24 hours after an entry', () => {
  it('goes once, to the same people, for an unreviewed intimate-image entry', async () => {
    const c = await file('intimate-image-removal');
    await add(c, 1);
    await tick(1);
    expect(await tick(24.99)).toMatchObject({ alerted: 0 });
    expect(await tick(25)).toMatchObject({ alerted: 1 });
    expect(await tick(60)).toMatchObject({ alerted: 0 });
    expect(mails).toHaveLength(2);
    expect(mails[1]).toMatchObject({
      copyLegal: true,
      subject: 'Takedown cases: information not yet reviewed on 1',
      text: expect.stringContaining(
        `1 entry still not marked reviewed. Earliest received ${at(1)}`
      ),
    });
  });

  it('does not go once the entry is reviewed', async () => {
    const c = await file('intimate-image-removal');
    await add(c, 1);
    await tick(1);
    await review(c);
    expect(await tick(25)).toMatchObject({ alerted: 0 });
    expect(mails).toHaveLength(1);
  });

  it('does not go for other forms', async () => {
    const [notice, suit] = [
      await file('dmca-notice'),
      await file('dmca-counter-notice', 'forwarded'),
    ];
    await add(notice, 1);
    await act(suit, 'report-suit', 1);
    await tick(1);
    await tick(30);
    expect(mails).toHaveLength(2);
  });

  it('shows on the case list when it fails to send', async () => {
    const c = await file('intimate-image-removal');
    await add(c, 1);
    await tick(1);
    expect(await tick(25, () => true)).toMatchObject({ alerted: 0, unsent: 1 });
    expect((await listed(c)).infoAlertUnsent).toBe(true);
    expect(await tick(25.25)).toMatchObject({ alerted: 1 });
  });

  it('leaves no failure on the case list once a review makes it moot', async () => {
    const c = await file('intimate-image-removal');
    await add(c, 1);
    await tick(1);
    await tick(25, () => true);
    await review(c);
    expect((await listed(c)).infoAlertUnsent).toBe(false);
    expect(await tick(25.25)).toMatchObject({ alerted: 0 });
  });
});
