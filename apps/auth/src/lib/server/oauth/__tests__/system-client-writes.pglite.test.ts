import { PGlite } from '@electric-sql/pglite';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type Dialect,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Rotating a service secret, turning skip consent on and editing a system app all write only while the row's redirect URIs (and,
 * for an edit, allowed origins; for a rotation, the grants) are as expected. Run against real Postgres, since those are
 * text[] columns and how the array reaches Postgres is what decides whether the write works at all.
 */

const { dbHandle } = vi.hoisted(() => ({ dbHandle: { current: null as unknown } }));
vi.mock('$lib/server/db/db', () => ({
  get db() {
    if (!dbHandle.current) throw new Error('the pglite client was not installed for this test');
    return dbHandle.current;
  },
}));
vi.mock('$lib/server/oauth/audit-log', () => ({ logOAuthEvent: vi.fn() }));
vi.mock('$lib/server/redis', () => ({ getRedis: () => null }));

vi.mock('@civitai/auth/secret-hash', () => ({
  generateSecretHash: (s: string) => `hash:${s}`,
  generateKey: () => 'the-secret',
}));

const { SERVICE_GRANT } = await import('../constants');
const { rotateServiceSecret, updateSystemClient, SYSTEM_USER_ID } = await import(
  '../system-clients'
);
const { actions } = await import('../../../../routes/admin/access/+page.server');

const PRELUDE = `
  CREATE TABLE "OauthClient" (
    "id" TEXT PRIMARY KEY, "userId" INTEGER, "name" TEXT NOT NULL DEFAULT '',
    "description" TEXT NOT NULL DEFAULT '', "redirectUris" TEXT[] NOT NULL DEFAULT '{}',
    "allowedOrigins" TEXT[] NOT NULL DEFAULT '{}', "isConfidential" BOOLEAN NOT NULL DEFAULT false,
    "skipConsent" BOOLEAN NOT NULL DEFAULT false, "grants" TEXT[] NOT NULL DEFAULT '{}', "secret" TEXT
  );
`;

let pg: PGlite;

function pgliteDialect(db: PGlite): Dialect {
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const result = await db.query(compiled.sql, compiled.parameters as unknown[]);
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not streamed');
    },
  };
  const noop = async () => undefined;
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => ({
      init: noop,
      acquireConnection: async () => connection,
      beginTransaction: noop,
      commitTransaction: noop,
      rollbackTransaction: noop,
      releaseConnection: noop,
      destroy: noop,
    }),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
}

async function seed(row: { redirectUris: string[]; allowedOrigins?: string[] }) {
  await pg.query(
    `INSERT INTO "OauthClient" ("id", "userId", "name", "redirectUris", "allowedOrigins", "isConfidential")
     VALUES ('c1', $1, 'Survey', $2, $3, true)`,
    [SYSTEM_USER_ID, row.redirectUris, row.allowedOrigins ?? []]
  );
}

const readRow = async () =>
  (
    await pg.query<{ redirectUris: string[]; allowedOrigins: string[]; skipConsent: boolean }>(
      `SELECT "redirectUris", "allowedOrigins", "skipConsent" FROM "OauthClient" WHERE "id" = 'c1'`
    )
  ).rows[0];

beforeEach(async () => {
  pg = new PGlite();
  await pg.exec(PRELUDE);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

afterEach(async () => {
  dbHandle.current = null;
  await pg.close();
});

describe('turning skip consent on from /admin/access', () => {
  const setSkipConsent = () => {
    const body = new FormData();
    body.set('id', 'c1');
    body.set('skipConsent', 'true');
    return (actions.setSkipConsent as (e: unknown) => Promise<unknown>)({
      request: new Request('https://auth.example.test/admin/access', { method: 'POST', body }),
      locals: { user: { id: 1 } },
    });
  };

  it.each([
    [['https://survey.civitai.com/oauth2-civitai-public/callback']],
    [['https://a.example/cb', 'https://b.example/cb']],
  ])('saves for an app with redirect URIs %j', async (redirectUris) => {
    await seed({ redirectUris });
    expect(await setSkipConsent()).toMatchObject({ success: true, skipConsent: true });
    expect((await readRow()).skipConsent).toBe(true);
  });

  it('saves for an app with no redirect URIs', async () => {
    await seed({ redirectUris: [] });
    expect(await setSkipConsent()).toMatchObject({ success: true });
    expect((await readRow()).skipConsent).toBe(true);
  });
});

describe('editing a system app', () => {
  const details = {
    name: 'Survey',
    description: '',
    redirectUris: ['https://survey.civitai.com/new/callback'],
  };

  it('saves, with or without allowed origins on the row', async () => {
    await seed({ redirectUris: ['https://survey.civitai.com/cb'], allowedOrigins: [] });
    expect(await updateSystemClient('c1', details, 1)).toEqual({ ok: true });
    expect(await readRow()).toMatchObject({
      redirectUris: details.redirectUris,
      allowedOrigins: ['https://survey.civitai.com'],
    });

    expect(
      await updateSystemClient('c1', { ...details, redirectUris: ['https://x.example/cb'] }, 1)
    ).toEqual({ ok: true });
    expect((await readRow()).redirectUris).toEqual(['https://x.example/cb']);
  });

  it('reports a conflict, writing nothing, when the URIs change between the read and the write', async () => {
    await seed({ redirectUris: ['https://survey.civitai.com/cb'] });
    // A concurrent edit lands after updateSystemClient reads the row and before it writes.
    const db = dbHandle.current as Kysely<never>;
    const realUpdate = db.updateTable.bind(db);
    vi.spyOn(db, 'updateTable').mockImplementationOnce((table) => {
      void pg.query(`UPDATE "OauthClient" SET "redirectUris" = '{https://other.example/cb}'`);
      return realUpdate(table);
    });
    expect(await updateSystemClient('c1', details, 1)).toEqual({ conflict: true });
    expect((await readRow()).redirectUris).toEqual(['https://other.example/cb']);
  });
});

describe('rotating a service client secret', () => {
  it('rotates a service client and refuses any other client', async () => {
    await pg.query(
      `INSERT INTO "OauthClient" ("id", "userId", "grants") VALUES
         ('svc', $1, $2), ('app', $1, '{authorization_code,client_credentials}')`,
      [SYSTEM_USER_ID, [SERVICE_GRANT]]
    );
    expect(await rotateServiceSecret('svc', 1)).toEqual({ clientSecret: 'the-secret' });
    expect(await rotateServiceSecret('app', 1)).toBeNull();
    const { rows } = await pg.query<{ id: string; secret: string | null }>(
      `SELECT "id", "secret" FROM "OauthClient" ORDER BY "id"`
    );
    expect(rows).toEqual([
      { id: 'app', secret: null },
      { id: 'svc', secret: 'hash:the-secret' },
    ]);
  });
});
