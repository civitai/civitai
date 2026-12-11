import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Kysely } from 'kysely';
import type { PGlite } from '@electric-sql/pglite';
import type { DB } from '@civitai/db-schema/kysely';
import { applyLabelStore } from '@civitai/shared/label-store-harness';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import { freshPglite } from '../../../../test/pglite';
import { pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';

const sendEmailStrict = vi.hoisted(() =>
  vi.fn(async (_: Record<string, unknown>) => ({ messageId: 'm' }))
);
vi.mock('@civitai/email', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@civitai/email')>()),
  sendEmailStrict,
}));
vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
const {
  recordVerdict,
  retryVerdictLabel,
  verdictSourceRef,
  loadTargetVerdicts,
  listVerdictQueues,
} = await import('../case-verdict');
const { verdictTargetViews } = await import('../case-verdict-view');

const MOD = 42;
const ORIGIN = 'https://mod.example.test';
const CLAIMANT_EMAIL = 'claimant@example.com';

let pg: PGlite;
let db: CasesDb;
let main: PGlite;
let mainDb: Kysely<DB>;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  main = await freshPglite();
  await main.exec(`CREATE TABLE "Image" (id integer PRIMARY KEY, url text NOT NULL, "userId" integer, type text NOT NULL DEFAULT 'image',
    "needsReview" text, "blockedFor" text);
    INSERT INTO "Image" (id, url, "userId") VALUES (7, 'img-7.jpeg', 500), (8, 'img-8.jpeg', 501);`);
  await applyLabelStore(main);
  mainDb = new Kysely<DB>({ dialect: pgliteDialect(main) });
  sendEmailStrict.mockClear();
  sendEmailStrict.mockImplementation(async () => ({ messageId: 'm' }));
  process.env.CASES_UNSURE_EMAIL = 'compliance@example.test';
});

/** A takedown case with one target per entity given; returns the ref and target ids. */
async function seedCase(
  processKey: string,
  targets: { type: string; id: number; state?: string }[]
) {
  const ref = `TD-26-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  const c = await pg.query<{ id: number }>(
    `INSERT INTO case_record (public_ref, process_key, state, source, received_at, submitter, details)
     VALUES ($1, $2, 'received', 'form', now(), $3, $4) RETURNING id`,
    [
      ref,
      processKey,
      JSON.stringify({ name: 'Claimant Name', email: CLAIMANT_EMAIL }),
      JSON.stringify({ work: 'https://portfolio.example/art' }),
    ]
  );
  const ids: number[] = [];
  for (const t of targets) {
    const r = await pg.query<{ id: number }>(
      `INSERT INTO case_target (case_id, url, entity_type, entity_id, state)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [c.rows[0].id, `https://civitai.com/x/${t.id}`, t.type, t.id, t.state ?? 'Pending']
    );
    ids.push(Number(r.rows[0].id));
  }
  return { ref, caseId: Number(c.rows[0].id), ids };
}

const deps = () => ({ actorId: MOD, origin: ORIGIN, db, mainDb });
const events = async (targetId: number) =>
  (
    await pg.query<{ id: number; type: string; data: Record<string, unknown> }>(
      'SELECT id, type, data FROM case_event WHERE case_target_id = $1 ORDER BY id',
      [targetId]
    )
  ).rows;
const targetState = async (id: number) =>
  (await pg.query<{ state: string }>('SELECT state FROM case_target WHERE id = $1', [id])).rows[0]
    .state;
const labels = async () =>
  (
    await main.query<Record<string, unknown>>(
      `SELECT l."sourceRef", l."labellerRef", l."value", l."reason", l."reasonNote", l."family",
              l."question", s."snapshot", s."subjectId"
       FROM label_store.label l JOIN label_store.subject s ON s."id" = l."subjectId" ORDER BY l."id"`
    )
  ).rows;

describe('recordVerdict', () => {
  it('records the verdict, keeps a style_only target and copies it to the label store', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'style_only', reason: 'style-only' },
      deps()
    );

    expect(out.label).toBe('saved');
    expect(await targetState(ids[0])).toBe('Kept');
    expect((await events(ids[0])).map((e) => e.type)).toEqual(['verdict_set', 'label_saved']);
    const [label] = await labels();
    expect(label).toMatchObject({
      sourceRef: verdictSourceRef(ids[0], out.eventId),
      value: 'style_only',
      reason: 'style-only',
      family: 'takedown',
      question: 'takedown.dmca.copy',
      subjectId: '7',
    });
  });

  it('leaves a near_copy target Pending', async () => {
    const { ref, ids } = await seedCase('dmca', [{ type: 'Image', id: 7 }]);
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    expect(await targetState(ids[0])).toBe('Pending');
  });

  it('keeps the note, the claimant and the moderator out of the label store', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    const note = 'Matches the portfolio piece at https://portfolio.example/art';
    await recordVerdict(ref, ids[0], { verdict: 'unsure', reason: 'needs-legal', note }, deps());

    // The note is kept, in the case.
    expect((await events(ids[0]))[0].data).toMatchObject({ note });
    const [label] = await labels();
    expect(label.reasonNote).toBeNull();
    expect(label.snapshot).toEqual({});
    const stored = JSON.stringify(label);
    for (const leak of ['portfolio', CLAIMANT_EMAIL, 'Claimant Name', `"${MOD}"`])
      expect(stored).not.toContain(leak);
    // Control: the same check sees a value that is there.
    expect(stored).toContain(`CaseTarget:${ids[0]}`);
  });

  it('refuses unsure without a note, and takes it with one', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    await expect(
      recordVerdict(ref, ids[0], { verdict: 'unsure', reason: 'needs-legal', note: '  ' }, deps())
    ).rejects.toMatchObject({ status: 400 });
    expect(await events(ids[0])).toEqual([]);

    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'why' },
      deps()
    );
    expect((await events(ids[0])).map((e) => e.type)).toContain('escalated_to_legal');
  });

  it('refuses a reason from another verdict', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    await expect(
      recordVerdict(ref, ids[0], { verdict: 'near_copy', reason: 'style-only' }, deps())
    ).rejects.toMatchObject({ status: 400 });
  });

  it('refuses a likeness claim and a target already acted on', async () => {
    const likeness = await seedCase('likeness-claim', [{ type: 'Image', id: 7 }]);
    await expect(
      recordVerdict(
        likeness.ref,
        likeness.ids[0],
        { verdict: 'near_copy', reason: 'copies-specific-work' },
        deps()
      )
    ).rejects.toMatchObject({ status: 409 });

    const removed = await seedCase('dmca-notice', [{ type: 'Image', id: 7, state: 'Removed' }]);
    await expect(
      recordVerdict(
        removed.ref,
        removed.ids[0],
        { verdict: 'near_copy', reason: 'copies-specific-work' },
        deps()
      )
    ).rejects.toMatchObject({ status: 409 });
  });

  it('mails compliance only the case link for unsure, and nothing for other verdicts', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [
      { type: 'Image', id: 7 },
      { type: 'Image', id: 8 },
    ]);
    await recordVerdict(ref, ids[1], { verdict: 'style_only', reason: 'style-only' }, deps());
    expect(sendEmailStrict).not.toHaveBeenCalled();

    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'secret note' },
      deps()
    );
    expect(sendEmailStrict).toHaveBeenCalledTimes(1);
    const mail = sendEmailStrict.mock.calls[0][0];
    expect(mail.to).toBe('compliance@example.test');
    expect(mail.text).toBe(`${ORIGIN}/cases/${ref}`);
    const all = JSON.stringify(mail);
    for (const leak of ['secret note', CLAIMANT_EMAIL, 'portfolio', 'Claimant Name'])
      expect(all).not.toContain(leak);
  });

  it('records a failed compliance mail on the case, keeping the verdict', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    sendEmailStrict.mockRejectedValueOnce(new Error('SES down'));
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'n' },
      deps()
    );
    expect(out.legalMailed).toBe(false);
    expect((await events(ids[0])).map((e) => e.type)).toEqual([
      'verdict_set',
      'escalated_to_legal',
      'label_saved',
      'legal_mail_failed',
    ]);
  });

  it('skips the label for a model target', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Model', id: 99 }]);
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    expect(out.label).toBe('skipped');
    expect((await events(ids[0]))[1]).toMatchObject({
      type: 'label_skipped',
      data: { reason: 'not-an-image' },
    });
    expect(await labels()).toEqual([]);
  });

  it('skips the label for an erased subject', async () => {
    await main.exec(`SELECT label_store.exclude('image', '7', 'erasure')`);
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    expect(out.label).toBe('skipped');
    expect((await events(ids[0])).at(-1)).toMatchObject({ data: { reason: 'erased' } });
  });

  it('leaves a failed label pending with the verdict in place, and a retry saves it', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    // A constraint the label breaks stands in for any store-side failure.
    await main.exec(
      `ALTER TABLE label_store.label ADD CONSTRAINT t_block CHECK ("value" <> 'near_copy')`
    );
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    expect(out.label).toBe('pending');
    expect((await events(ids[0])).map((e) => e.type)).toEqual(['verdict_set']);
    expect(await targetState(ids[0])).toBe('Pending');

    await main.exec(`ALTER TABLE label_store.label DROP CONSTRAINT t_block`);
    expect(await retryVerdictLabel(ref, ids[0], { db, mainDb })).toBe('saved');
    const evs = await events(ids[0]);
    expect(evs.map((e) => e.type)).toEqual(['verdict_set', 'label_saved']);
    expect((await labels())[0].sourceRef).toBe(verdictSourceRef(ids[0], out.eventId));
  });

  it('appends label_saved when the label with that ref already exists', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    const out = await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    // Lose the event, as a crash between the store and the case would.
    await pg.query(`DELETE FROM case_event WHERE type = 'label_saved'`);
    expect(await retryVerdictLabel(ref, ids[0], { db, mainDb })).toBe('saved');
    expect((await labels()).map((l) => l.sourceRef)).toEqual([
      verdictSourceRef(ids[0], out.eventId),
    ]);
    expect((await events(ids[0])).map((e) => e.type)).toEqual(['verdict_set', 'label_saved']);
  });

  it('gives a changed verdict a new label, and lets a style_only target be reopened', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    await recordVerdict(ref, ids[0], { verdict: 'style_only', reason: 'style-only' }, deps());
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    expect(await targetState(ids[0])).toBe('Pending');
    expect((await labels()).map((l) => l.value)).toEqual(['style_only', 'near_copy']);
  });

  it('never makes the question trainable', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    const rules = await main.query(
      `SELECT 1 FROM label_store.rule WHERE "question" = 'takedown.dmca.copy'`
    );
    expect(rules.rows).toEqual([]);
    const trainable = await main.query<{ trainable: boolean }>(
      `SELECT "trainable" FROM label_store.consensus WHERE "question" = 'takedown.dmca.copy'`
    );
    expect(trainable.rows.length).toBeGreaterThan(0);
    expect(trainable.rows.every((r) => r.trainable === false)).toBe(true);
  });
});

describe('the case page verdict view', () => {
  it('shows a reviewer without pii the work links and verdicts, but not the note', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [{ type: 'Image', id: 7 }]);
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'my note' },
      deps()
    );

    const view = await loadTargetVerdicts(ref, { pii: false, db });
    if (!view.takedown) throw new Error('expected a takedown case');
    expect(view.claimedWork).toEqual(['https://portfolio.example/art']);
    expect(view.verdicts[ids[0]]).toMatchObject({ verdict: 'unsure', note: null, label: 'saved' });
    // Control: with pii the note is there.
    const full = await loadTargetVerdicts(ref, { pii: true, db });
    expect(full.takedown && full.verdicts[ids[0]].note).toBe('my note');
  });

  it('keeps an Unsure target waiting, and a likeness claim out', async () => {
    const { ref, ids } = await seedCase('dmca', [{ type: 'Image', id: 7 }]);
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'n' },
      deps()
    );
    expect(await targetState(ids[0])).toBe('Pending');
    const likeness = await seedCase('likeness-claim', [{ type: 'Image', id: 8 }]);
    expect((await loadTargetVerdicts(likeness.ref, { db, pii: true })).takedown).toBe(false);
  });

  it('gives a withheld image no media, url or id, and its neighbour all three', async () => {
    const targets = [
      { id: 1, url: 'https://civitai.com/images/7', entityType: 'Image', entityId: 7 },
      { id: 2, url: 'https://civitai.com/images/8', entityType: 'Image', entityId: 8 },
    ];
    const views = await verdictTargetViews(
      targets,
      {},
      {
        mainDb,
        withheldIds: async () => new Set([7]),
      }
    );
    expect(views[1]).toMatchObject({ withheld: true, media: null });
    expect(targets[0]).toMatchObject({ url: null, entityId: null });
    expect(views[2]).toMatchObject({ withheld: false, media: { id: 8, url: 'img-8.jpeg' } });
    expect(targets[1]).toMatchObject({ url: 'https://civitai.com/images/8', entityId: 8 });
  });
});

describe('listVerdictQueues', () => {
  it('lists imported and filed DMCA cases waiting on a verdict, Unsure ones too, and no likeness claim', async () => {
    const imported = await seedCase('dmca', [{ type: 'Image', id: 7 }]);
    const filed = await seedCase('dmca-notice', [{ type: 'Model', id: 99 }]);
    const unsure = await seedCase('dmca-notice', [{ type: 'Image', id: 8 }]);
    const likeness = await seedCase('likeness-claim', [{ type: 'Image', id: 7 }]);
    await recordVerdict(
      unsure.ref,
      unsure.ids[0],
      { verdict: 'unsure', reason: 'needs-legal', note: 'n' },
      deps()
    );

    const refs = (await listVerdictQueues({ db })).needsVerdict.map((r) => r.publicRef);
    expect(refs).toEqual(expect.arrayContaining([imported.ref, filed.ref, unsure.ref]));
    expect(refs).not.toContain(likeness.ref);
  });

  it('moves a case to No run yet once every target has a verdict, with who gave it', async () => {
    const { ref, ids } = await seedCase('dmca-notice', [
      { type: 'Image', id: 7 },
      { type: 'Image', id: 8 },
    ]);
    await recordVerdict(
      ref,
      ids[0],
      { verdict: 'near_copy', reason: 'copies-specific-work' },
      deps()
    );
    // Control: one target still waits, so the case is still listed.
    expect((await listVerdictQueues({ db })).needsVerdict.map((r) => r.publicRef)).toContain(ref);

    await recordVerdict(ref, ids[1], { verdict: 'style_only', reason: 'style-only' }, deps());
    const q = await listVerdictQueues({ db });
    expect(q.needsVerdict.map((r) => r.publicRef)).not.toContain(ref);
    expect(q.noRunYet).toEqual([
      expect.objectContaining({
        publicRef: ref,
        targetId: ids[0],
        verdict: 'near_copy',
        actorId: MOD,
      }),
      expect.objectContaining({
        publicRef: ref,
        targetId: ids[1],
        verdict: 'style_only',
        actorId: MOD,
      }),
    ]);
  });
});
