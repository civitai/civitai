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

// The decide/reopen a moderator's key reaches: grants resolved for real from User/UserRole and the
// page-grant rows, the PII lockdown checked for real, the case tables in pglite. Only the page-grant
// LOAD (its rows live in another database), Redis and the log sink are faked.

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
    [permissionKey('cases.act')]: ['moderator:act'],
  }),
}));

const { serveCaseAct } = await import('../case-act');
const { fileIntakeCase } = await import('../intake');

const DDL = executableSchemaSql(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../../../../cases/schema.sql'),
    'utf8'
  )
);

const definition = processDefinitionSchema.parse({
  key: 'dmca-notice',
  title: 'DMCA copyright notice',
  mailbox: 'dmca@civitai.com',
  fields: [
    { id: 'urls', label: 'URLs', kind: 'urlList', required: true },
    { id: 'email', label: 'Email', kind: 'email', required: true },
  ],
  states: [{ id: 'received', label: 'Received' }],
  initialState: 'received',
  clocks: [],
  publicActions: [],
});

const ACT_MOD = 41; // /cases and cases.act
const READ_MOD = 42; // /cases only
const NOT_MOD = 43; // holds the roles, but is not a moderator
const NO_PAGE = 44; // cases.act, but not the /cases page

let pg: PGlite;
let db: CasesDb;
let ref: string;

const caseRow = async () =>
  (
    await pg.query<{ decision: string | null; handled_by_id: number | null }>(
      'SELECT decision, handled_by_id FROM case_record WHERE public_ref = $1',
      [ref]
    )
  ).rows[0];

const events = async (type: string) =>
  (
    await pg.query<{ actor_id: number; data: unknown }>(
      `SELECT e.actor_id, e.data FROM case_event e JOIN case_record c ON c.id = e.case_id
       WHERE c.public_ref = $1 AND e.type = $2`,
      [ref, type]
    )
  ).rows;

beforeEach(async () => {
  ({ pg, db } = await casesPglite());
  // The lockdown passes only once the read-only role exists and the schema has shut it out.
  await pg.exec('CREATE ROLE internal_tools_ro');
  await pg.exec(DDL);
  await pg.exec(`
    CREATE TABLE "User" ("id" INTEGER PRIMARY KEY, "isModerator" BOOLEAN, "bannedAt" TIMESTAMP(3), "deletedAt" TIMESTAMP(3));
    CREATE TABLE "UserRole" ("userId" INTEGER, "role" TEXT);
    INSERT INTO "User" VALUES (${ACT_MOD}, true, NULL), (${READ_MOD}, true, NULL), (${NOT_MOD}, false, NULL),
      (${NO_PAGE}, true, NULL);
    INSERT INTO "UserRole" VALUES (${ACT_MOD}, 'moderator:cases'), (${ACT_MOD}, 'moderator:act'),
      (${READ_MOD}, 'moderator:cases'), (${NOT_MOD}, 'moderator:cases'), (${NOT_MOD}, 'moderator:act'),
      (${NO_PAGE}, 'moderator:act');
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
      values: { urls: ['https://civitai.com/images/7'], email: 'claimant@example.com' },
      receivedAt: new Date('2026-11-20T10:00:00Z'),
    },
    { db }
  );
  ref = filed.publicRef;
});

describe('case act by key', () => {
  it('decides and reopens as the named moderator', async () => {
    await expect(
      serveCaseAct({
        action: 'decide',
        ref,
        userId: ACT_MOD,
        decision: 'rejected',
        reason: 'why',
        seen: 0,
      })
    ).resolves.toEqual({
      ok: true,
      result: { ref, action: 'decide', decision: 'rejected' },
    });
    expect(await caseRow()).toEqual({ decision: 'rejected', handled_by_id: ACT_MOD });
    expect(await events('decided')).toEqual([
      { actor_id: ACT_MOD, data: { decision: 'rejected', reason: 'why', kept: [] } },
    ]);

    const reopened = await serveCaseAct({
      action: 'reopen',
      ref,
      userId: ACT_MOD,
      reason: 'wrong item',
    });
    expect(reopened).toMatchObject({ ok: true, result: { ref, action: 'reopen' } });
    expect((await caseRow()).decision).toBeNull();
    expect(await events('undecided')).toEqual([
      { actor_id: ACT_MOD, data: { reason: 'wrong item' } },
    ]);
  });

  it.each([
    ['a moderator without cases.act', READ_MOD],
    ['a moderator with cases.act but not the /cases page', NO_PAGE],
    ['an account that is not a moderator', NOT_MOD],
    ['an unknown account', 999],
  ])('refuses %s and writes nothing', async (_, userId) => {
    await expect(
      serveCaseAct({ action: 'decide', ref, userId, decision: 'rejected', reason: 'why', seen: 0 })
    ).resolves.toMatchObject({ ok: false, status: 403 });
    expect((await caseRow()).decision).toBeNull();
    expect(await events('decided')).toEqual([]);
  });

  it('passes the engine refusals through with their status', async () => {
    await serveCaseAct({
      action: 'decide',
      ref,
      userId: ACT_MOD,
      decision: 'rejected',
      reason: 'why',
      seen: 0,
    });
    await expect(
      serveCaseAct({
        action: 'decide',
        ref,
        userId: ACT_MOD,
        decision: 'rejected',
        reason: 'why',
        seen: 0,
      })
    ).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(
      serveCaseAct({
        action: 'decide',
        ref: 'TD-26-ZZZZZZ',
        userId: ACT_MOD,
        decision: 'rejected',
        reason: 'why',
        seen: 0,
      })
    ).resolves.toMatchObject({ ok: false, status: 404 });
  });

  it('answers 503 and writes nothing while the read-only role can read the case tables', async () => {
    await pg.exec('GRANT SELECT ON case_record TO internal_tools_ro');
    await expect(
      serveCaseAct({
        action: 'decide',
        ref,
        userId: ACT_MOD,
        decision: 'rejected',
        reason: 'why',
        seen: 0,
      })
    ).resolves.toMatchObject({ ok: false, status: 503 });
    expect((await caseRow()).decision).toBeNull();
  });
});
