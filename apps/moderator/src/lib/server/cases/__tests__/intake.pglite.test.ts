import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';

vi.mock('../../redis', () => ({ getSysRedis: () => ({}) }));
const { fileIntakeCase, IntakeRefusedError, addBusinessDays, RELATED_SCAN_LIMIT } = await import(
  '../intake'
);
const { importBatch, undoImport } = await import('../backlog-import');

const def = (
  key = 'dmca-notice',
  clocks: unknown[] = [{ id: 'target', label: 'T', startsOn: 'receipt', hours: 48 }]
) =>
  processDefinitionSchema.parse({
    key,
    title: 'DMCA',
    mailbox: 'dmca@civitai.com',
    fields: [
      { id: 'work', label: 'The work', kind: 'textarea', required: true },
      { id: 'urls', label: 'URLs', kind: 'urlList', required: true },
      { id: 'name', label: 'Name', kind: 'text', required: true },
      { id: 'email', label: 'Email', kind: 'email', required: true },
      { id: 'good-faith', label: 'Good faith', kind: 'checkbox', required: true },
      { id: 'signature', label: 'Signature', kind: 'signature', required: true },
    ],
    states: [{ id: 'received', label: 'Received' }],
    initialState: 'received',
    clocks,
  });
const values = {
  work: 'My drawing',
  urls: ['https://civitai.com/images/7', 'https://example.com/x'],
  name: 'A Person',
  email: 'a@example.com',
  'good-faith': true,
  signature: 'A Person',
};

let pg: PGlite;
let db: CasesDb;
let versionId: number;
beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  const d = await pg.query<{ id: number }>(
    "INSERT INTO process_definition (key) VALUES ('dmca-notice') RETURNING id"
  );
  const v = await pg.query<{ id: number }>(
    "INSERT INTO process_definition_version (definition_id, definition, created_by_id) VALUES ($1, '{}', 1) RETURNING id",
    [d.rows[0].id]
  );
  versionId = Number(v.rows[0].id);
});

describe('fileIntakeCase', () => {
  it('files the record, a target per URL, the party and a received event', async () => {
    const receivedAt = new Date('2026-11-20T10:00:00Z');
    const out = await fileIntakeCase({ definition: def(), versionId, values, receivedAt }, { db });
    expect(out.publicRef).toMatch(/^TD-26-/);
    const rec = (await pg.query<Record<string, unknown>>('SELECT * FROM case_record')).rows[0];
    expect(rec).toMatchObject({ process_key: 'dmca-notice', state: 'received', source: 'form' });
    expect(new Date(rec.due_at as string).toISOString()).toBe('2026-11-22T10:00:00.000Z');
    expect(rec.submitter).toEqual({ name: 'A Person', email: 'a@example.com' });
    expect((rec.statements as { id: string }[]).map((s) => s.id)).toEqual([
      'good-faith',
      'signature',
    ]);
    expect(rec.details).toEqual({ work: 'My drawing', urls: values.urls });
    const targets = (await pg.query('SELECT entity_type, entity_id FROM case_target ORDER BY id'))
      .rows;
    expect(targets).toEqual([
      { entity_type: 'Image', entity_id: 7 },
      { entity_type: null, entity_id: null },
    ]);
    const party = (
      await pg.query<{ role: string; address_hash: string }>(
        'SELECT role, address_hash FROM case_party'
      )
    ).rows[0];
    expect(party.role).toBe('claimant');
    expect(party.address_hash).not.toContain('example.com');
    expect((await pg.query('SELECT type FROM case_event')).rows).toEqual([{ type: 'received' }]);
  });

  it('files a counter-notice as the uploader', async () => {
    await fileIntakeCase({ definition: def('dmca-counter-notice'), versionId, values }, { db });
    expect((await pg.query('SELECT role FROM case_party')).rows).toEqual([{ role: 'uploader' }]);
  });

  it('writes nothing for a refused request', async () => {
    await expect(
      fileIntakeCase(
        { definition: def(), versionId, values: { ...values, 'good-faith': false } },
        { db }
      )
    ).rejects.toBeInstanceOf(IntakeRefusedError);
    expect((await pg.query('SELECT count(*)::int AS n FROM case_record')).rows[0]).toEqual({
      n: 0,
    });
  });
});

describe('possible duplicate', () => {
  const file = (over: Partial<Parameters<typeof fileIntakeCase>[0]> = {}) =>
    fileIntakeCase({ definition: def(), versionId, values, ...over }, { db });
  const related = async (ref: string) =>
    (
      await pg.query<{ related: string | null; event: { related?: string } }>(
        `SELECT r.public_ref AS related, e.data AS event FROM case_record c
         LEFT JOIN case_record r ON r.id = c.related_case_id
         JOIN case_event e ON e.case_id = c.id WHERE c.public_ref = $1`,
        [ref]
      )
    ).rows[0];

  it('links a case to the newest one from the same address about the same item', async () => {
    await file({ receivedAt: new Date('2026-11-01T00:00:00Z') });
    const newer = await file({ receivedAt: new Date('2026-11-02T00:00:00Z') });
    const out = await file({
      values: { ...values, email: 'A@Example.com', urls: ['https://civitai.com/images/7'] },
    });
    expect(await related(out.publicRef)).toEqual({
      related: newer.publicRef,
      event: expect.objectContaining({ related: newer.publicRef }),
    });
  });

  it('does not link the same address on another item, or a test case', async () => {
    await file({ values: { ...values, urls: ['https://civitai.com/images/8'] } });
    await file({ isTest: true });
    const out = await file();
    const row = await related(out.publicRef);
    expect(row.related).toBeNull();
    expect(row.event).not.toHaveProperty('related');
  });

  it('does not link another address on the same item', async () => {
    await file({ values: { ...values, email: 'b@example.com' } });
    expect((await related((await file()).publicRef)).related).toBeNull();
  });

  it('reads only the newest RELATED_SCAN_LIMIT rows, and the newest match still wins', async () => {
    await file({ receivedAt: new Date('2026-01-01T00:00:00Z') });
    const newest = await file({ receivedAt: new Date('2026-11-30T00:00:00Z') });
    // Other submitters' cases about the same item, between the two matches.
    await pg.query(
      `WITH c AS (
         INSERT INTO case_record (public_ref, process_key, state, source, received_at, submitter)
         SELECT 'TD-26-N' || g, 'dmca-notice', 'received', 'import',
                timestamptz '2026-06-01' + g * interval '1 minute', jsonb_build_object('email', 'o' || g || '@example.com')
         FROM generate_series(1, $1) g RETURNING id)
       INSERT INTO case_target (case_id, url, entity_type, entity_id)
       SELECT id, 'https://civitai.com/images/7', 'Image', 7 FROM c`,
      [RELATED_SCAN_LIMIT]
    );
    // Probes are test cases, so they never become a match themselves.
    const probe = async () => (await related((await file({ isTest: true })).publicRef)).related;
    expect(await probe()).toBe(newest.publicRef);
    await pg.query('UPDATE case_record SET is_test = true WHERE public_ref = $1', [
      newest.publicRef,
    ]);
    // The only remaining match is past the cap.
    expect(await probe()).toBeNull();
  });

  it('links an imported notice to a form case, and a form case to an import', async () => {
    const formed = await file({ receivedAt: new Date('2026-11-01T00:00:00Z') });
    const batch = {
      batchId: 'dup-test',
      processKey: 'dmca-notice',
      expected: { T1: 1 },
      cases: [
        {
          receivedAt: '2026-11-03T00:00:00Z',
          state: 'Actioned',
          submitter: { email: 'A@EXAMPLE.com' },
          targets: [
            {
              key: 1,
              url: 'https://civitai.com/images/7',
              entityType: 'Image',
              entityId: 7,
              state: 'Removed' as const,
            },
          ],
          notices: [
            {
              target: 1,
              noticeId: 'T1',
              recipientRole: 'uploader' as const,
              to: 'up@example.test',
              subject: 'S',
              body: 'B',
            },
          ],
        },
      ],
    };
    await importBatch(batch, { actorId: 1, db });
    const imported = (
      await pg.query<{ public_ref: string }>(
        "SELECT public_ref FROM case_record WHERE source = 'import'"
      )
    ).rows[0].public_ref;
    expect(await related(imported)).toEqual({
      related: formed.publicRef,
      event: expect.objectContaining({ related: formed.publicRef }),
    });
    const out = await file({ values: { ...values, email: ' a@example.com ' } });
    expect((await related(out.publicRef)).related).toBe(imported);

    await undoImport('dup-test', { actorId: 1, db });
    expect((await related(out.publicRef)).related).toBeNull();
    expect((await related(imported)).related).toBeNull();
  });
});

describe('addBusinessDays', () => {
  it('skips the weekend', () => {
    // Friday + 1 business day is Monday.
    expect(addBusinessDays(new Date('2026-11-20T12:00:00Z'), 1).toISOString()).toBe(
      '2026-11-23T12:00:00.000Z'
    );
  });
});
