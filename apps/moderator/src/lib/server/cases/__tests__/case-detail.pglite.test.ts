import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { processDefinitionSchema } from '@civitai/moderation/process-definition';
import { permissionKey } from '$lib/permissions';
import { executableSchemaSql, pgliteDialect } from '../../__tests__/abuse-detection-pglite.harness';
import type { CasesDb } from '../cases.db';
import { casesPglite } from './cases-pglite.harness';
import { serveCaseFeed } from '../case-feed';

// The read a moderator's key reaches: grants resolved for real from User/UserRole and the page-grant
// rows, the PII lockdown checked for real, the case tables in pglite. Only the page-grant LOAD (its rows
// live in another database), Redis and the log sink are faked.

const { handle } = vi.hoisted(() => ({ handle: { db: null as unknown } }));
vi.mock('../../db', () => ({
  get dbRead() {
    return handle.db;
  },
  get dbWrite() {
    return handle.db;
  },
}));
vi.mock('../cases.db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cases.db')>()),
  casesDb: () => handle.db,
}));
vi.mock('../../redis', () => ({ getRedis: vi.fn(), getSysRedis: vi.fn() }));
vi.mock('../../axiom', () => ({ logToAxiom: vi.fn(), logAxiomError: vi.fn() }));
vi.mock('../../page-access', () => ({
  loadPageAccessGrants: async () => ({
    '/cases': ['moderator:cases'],
    [permissionKey('cases.pii')]: ['moderator:pii'],
  }),
}));

const { loadCaseDetail, serveCaseDetail, CASE_DETAIL_CAP } = await import('../case-detail');
const { fileIntakeCase } = await import('../intake');

const DDL = executableSchemaSql(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../../../cases/schema.sql'),
    'utf8'
  )
);

const CANARY = 'canary-7f3a@example.com';
const CANARY_NAME = 'Canary Q. Person';

const definition = processDefinitionSchema.parse({
  key: 'dmca-notice',
  title: 'DMCA copyright notice',
  mailbox: 'dmca@civitai.com',
  fields: [
    { id: 'urls', label: 'URLs', kind: 'urlList', required: true },
    { id: 'email', label: 'Email', kind: 'email', required: true },
    { id: 'name', label: 'Name', kind: 'text', required: true },
    // Contact under a name intake does not treat as contact: it lands in details.
    { id: 'claimant-phone', label: 'Phone', kind: 'text', required: false },
    {
      id: 'relationship',
      label: 'Your relationship to the work',
      kind: 'select',
      required: true,
      options: [{ value: 'owner', label: 'I own it' }],
    },
    { id: 'good-faith', label: 'I believe in good faith', kind: 'checkbox', required: true },
    { id: 'signature', label: 'Signature', kind: 'signature', required: true },
  ],
  states: [{ id: 'received', label: 'Received' }],
  initialState: 'received',
  clocks: [],
  publicActions: [],
});

const PII_MOD = 31; // /cases and cases.pii
const CASES_MOD = 32; // /cases only
const NO_PAGE = 33; // a moderator without /cases

let pg: PGlite;
let db: CasesDb;
let formRef: string;
let importRef: string;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  // The lockdown passes only once the read-only role exists and the schema has shut it out.
  await pg.exec('CREATE ROLE internal_tools_ro');
  await pg.exec(DDL);
  await pg.exec(`
    CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "isModerator" BOOLEAN, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "UserRole" ("userId" INTEGER, "role" TEXT);
    INSERT INTO "User" VALUES (${PII_MOD}, true, NULL), (${CASES_MOD}, true, NULL), (${NO_PAGE}, true, NULL);
    INSERT INTO "UserRole" VALUES (${PII_MOD}, 'moderator:cases'), (${PII_MOD}, 'moderator:pii'),
      (${CASES_MOD}, 'moderator:cases');
  `);
  handle.db = new Kysely({ dialect: pgliteDialect(pg) });

  const d = await pg.query<{ id: number }>(
    "INSERT INTO process_definition (key) VALUES ('dmca-notice') RETURNING id"
  );
  const v = await pg.query<{ id: number }>(
    'INSERT INTO process_definition_version (definition_id, definition, created_by_id) VALUES ($1, $2, 1) RETURNING id',
    [d.rows[0].id, JSON.stringify(definition)]
  );
  const filed = await fileIntakeCase(
    {
      definition,
      versionId: Number(v.rows[0].id),
      values: {
        urls: ['https://civitai.com/images/7'],
        email: CANARY,
        name: CANARY_NAME,
        'claimant-phone': `call ${CANARY}`,
        relationship: 'owner',
        'good-faith': true,
        signature: CANARY_NAME,
      },
      receivedAt: new Date('2026-11-20T10:00:00Z'),
    },
    { db }
  );
  const formId = await caseId(filed.publicRef);
  formRef = filed.publicRef;
  await pg.query(
    `INSERT INTO case_notice (case_id, target_key, notice_id, recipient_role, recipient_address,
       address_hash, subject_snapshot, body_snapshot)
     VALUES ($1, 0, 'receipt', 'claimant', $2, 'h', 'We received your notice', $3)`,
    [formId, CANARY, `Dear ${CANARY_NAME}`]
  );
  await pg.query(
    `INSERT INTO case_event (case_id, actor_id, type, data) VALUES ($1, 5, 'note', $2)`,
    [formId, JSON.stringify({ to: CANARY })]
  );

  importRef = 'TD-26-IMP0RT';
  const { rows } = await pg.query<{ id: number }>(
    `INSERT INTO case_record (public_ref, process_key, state, source, received_at, import_batch_id,
       submitter, details)
     VALUES ($1, 'canary-process', $4, 'import', '2026-11-01T00:00:00Z', 'batch-1', $2, $3)
     RETURNING id`,
    [
      importRef,
      JSON.stringify({ email: CANARY }),
      JSON.stringify({ note: `from ${CANARY}` }),
      `Awaiting proof from ${CANARY_NAME}`,
    ]
  );
  await pg.query(
    `INSERT INTO case_notice (case_id, target_key, notice_id, recipient_role, recipient_address,
       address_hash, subject_snapshot, body_snapshot)
     VALUES ($1, 0, 'canary-notice', 'claimant', $2, 'h', $3, 'text')`,
    [rows[0].id, CANARY, `Re: your notice, ${CANARY_NAME}`]
  );
  await pg.query(
    `INSERT INTO case_target (case_id, url, entity_type, entity_id) VALUES ($1, $2, 'canary-type', 9),
       ($1, 'https://civitai.com/images/8', 'image', 8)`,
    [rows[0].id, `https://portfolio.example/${CANARY}`]
  );
});

const caseId = async (ref: string) =>
  Number(
    (await pg.query<{ id: number }>('SELECT id FROM case_record WHERE public_ref = $1', [ref]))
      .rows[0].id
  );

const piiReads = async () =>
  (
    await pg.query<{ actor_id: number; data: { via: string } }>(
      "SELECT actor_id, data FROM case_event WHERE type = 'pii_read' ORDER BY id"
    )
  ).rows;

describe('case detail', () => {
  it('shows no contact anywhere to a moderator without cases.pii, and records no read', async () => {
    for (const ref of [formRef, importRef]) {
      const answer = await serveCaseDetail({ ref, userId: CASES_MOD });
      expect(answer.ok).toBe(true);
      const text = JSON.stringify(answer);
      expect(text).not.toContain('canary');
      expect(text).not.toContain('Canary');
    }
    expect(await piiReads()).toEqual([]);
  });

  it('keeps the shape a moderator without cases.pii needs: statements as given, targets, notice status', async () => {
    const answer = await serveCaseDetail({ ref: formRef, userId: CASES_MOD });
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.detail.pii).toBe(false);
    expect(answer.detail.statements).toEqual([
      { id: 'good-faith', label: 'I believe in good faith', given: true },
      { id: 'signature', label: 'Signature', given: true },
    ]);
    expect(answer.detail.notices).toEqual([
      {
        id: expect.any(Number),
        noticeId: 'receipt',
        role: 'claimant',
        status: 'pending',
        sentAt: null,
      },
    ]);
    expect(answer.detail.details).toEqual({
      relationship: { label: 'Your relationship to the work', value: 'I own it' },
    });
    expect(answer.detail.targets).toMatchObject([{ url: null, entityType: 'Image', entityId: 7 }]);
    expect(answer.detail.targets[0]).not.toHaveProperty('uploaderUserId');
    expect(answer.detail.targets[0]).not.toHaveProperty('strikeId');
  });

  it('shows contact to a cases.pii holder and records exactly one read, as them', async () => {
    const answer = await serveCaseDetail({ ref: formRef, userId: PII_MOD });
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.detail.submitter).toEqual({ email: CANARY, name: CANARY_NAME });
    expect(answer.detail.details).toMatchObject({ 'claimant-phone': `call ${CANARY}` });
    expect(answer.detail.notices[0]).toMatchObject({ to: CANARY, body: `Dear ${CANARY_NAME}` });
    expect(answer.detail.targets[0]).toMatchObject({ url: 'https://civitai.com/images/7' });
    expect(await piiReads()).toEqual([{ actor_id: PII_MOD, data: { via: 'api' } }]);
  });

  it('refuses a moderator who may not open /cases, and an account that is not a moderator', async () => {
    await expect(serveCaseDetail({ ref: formRef, userId: NO_PAGE })).resolves.toMatchObject({
      ok: false,
      status: 403,
    });
    await expect(serveCaseDetail({ ref: formRef, userId: 999 })).resolves.toMatchObject({
      ok: false,
      status: 403,
    });
    expect(await piiReads()).toEqual([]);
  });

  it('answers 404 for an unknown reference, and records no read', async () => {
    const before = (await piiReads()).length;
    await expect(serveCaseDetail({ ref: 'TD-26-ZZZZZZ', userId: PII_MOD })).resolves.toMatchObject({
      ok: false,
      status: 404,
    });
    expect(await piiReads()).toHaveLength(before);
  });

  it('answers 503 and reads nothing while the read-only role can read the case tables', async () => {
    await pg.exec('GRANT SELECT ON case_record TO internal_tools_ro');
    await expect(serveCaseDetail({ ref: formRef, userId: PII_MOD })).resolves.toMatchObject({
      ok: false,
      status: 503,
    });
    expect(await piiReads()).toEqual([]);
  });

  it("hides an imported case's free-text state, process and notice ids without cases.pii", async () => {
    const answer = await serveCaseDetail({ ref: importRef, userId: CASES_MOD });
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.detail).toMatchObject({
      process: 'import',
      state: { id: null, label: 'Imported' },
      notices: [{ noticeId: null, role: 'claimant' }],
      targets: [
        { url: null, entityType: null, entityId: null },
        { url: null, entityType: 'Image', entityId: 8 },
      ],
    });
  });

  it('answers a reader without cases.pii the same through the feed as on the page', async () => {
    await pg.query(
      `INSERT INTO case_target (case_id, url) VALUES ($1, 'https://portfolio.example/w')`,
      [await caseId(formRef)]
    );
    await pg.query(`INSERT INTO case_event (case_id, type, data) VALUES ($1, 'state', $2)`, [
      await caseId(importRef),
      JSON.stringify({ from: `Awaiting proof from ${CANARY_NAME}` }),
    ]);
    for (const ref of [formRef, importRef]) {
      const page = await serveCaseDetail({ ref, userId: CASES_MOD });
      if (!page.ok) throw new Error(page.message);
      const feed = await (
        await serveCaseFeed({ ref, limit: 1 }, { rateLimit: () => undefined, log: () => undefined })
      ).json();
      expect(feed.process_key).toBe(page.detail.process);
      expect(feed.state).toBe(page.detail.state.id ?? page.detail.state.label);
      expect(
        feed.targets.map((t: { entity_type: string | null; entity_id: number | null }) => [
          t.entity_type,
          t.entity_id,
        ])
      ).toEqual(page.detail.targets.map((t) => [t.entityType, t.entityId]));
      for (const body of [JSON.stringify(page), JSON.stringify(feed)]) {
        expect(body).not.toMatch(/canary|portfolio\.example/i);
      }
    }
  });

  it('shows an imported case as stored to a cases.pii holder', async () => {
    const answer = await serveCaseDetail({ ref: importRef, userId: PII_MOD });
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.detail).toMatchObject({
      process: 'canary-process',
      state: { id: `Awaiting proof from ${CANARY_NAME}` },
      notices: [{ noticeId: 'canary-notice' }],
      targets: [{ entityType: 'canary-type', entityId: 9 }, { entityType: 'image' }],
    });
  });

  it('caps the timeline at the newest rows and says so', async () => {
    const id = await caseId(importRef);
    await pg.query(
      `INSERT INTO case_event (case_id, type) SELECT $1, 'tick-' || g FROM generate_series(1, $2) g`,
      [id, CASE_DETAIL_CAP + 1]
    );
    const detail = await loadCaseDetail(importRef, { pii: false, actorId: CASES_MOD, via: 'page' });
    expect(detail?.timeline).toHaveLength(CASE_DETAIL_CAP);
    expect(detail?.timeline[0].type).toBe(`tick-${CASE_DETAIL_CAP + 1}`);
    expect(detail?.timelineTruncated).toBe(true);
  });
});
