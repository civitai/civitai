import { PGlite } from '@electric-sql/pglite';
import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type Dialect,
} from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The opt-in to publishing without asking is read and written by hand-built Kysely statements
// whose WHERE is the bound (this viewer, this app, a live spend grant, this version), so they run
// against real Postgres.

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({ kysely: null as unknown }));
vi.mock('~/server/db/kyselyDb', () => ({
  get kyselyRead() {
    return holder.kysely;
  },
  get kyselyWrite() {
    return holder.kysely;
  },
}));

// The app's current version, which the Activity list keys the opt-in against: both apps run
// the version KEY was taken on unless a test ships a new one.
const appVersion = new Map<string, string>();
const { dbMock } = await import('~/__tests__/mocks/db.mock');
dbMock.dbRead.appBlock.findMany.mockImplementation((async (args: {
  where: { id: { in: string[] } };
}) =>
  args.where.id.in.map((id) => ({
    id,
    currentVersionSha: appVersion.get(id) ?? 'aaa',
    version: '1',
    approvedScopes: [SPEND],
  }))) as never);

const {
  listPublishStandingAppBlockIds,
  optInPublishStanding,
  optOutPublishStanding,
  optOutPublishStandingForUsers,
  readPublishStanding,
} = await import('~/server/services/blocks/scope-grant.service');

let pg: PGlite;
const dialect = (db: PGlite): Dialect => {
  const connection: DatabaseConnection = {
    async executeQuery(compiled) {
      const result = await db.query(compiled.sql, compiled.parameters as unknown[]);
      return { rows: result.rows as never[], numAffectedRows: BigInt(result.affectedRows ?? 0) };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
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
    createIntrospector: (k) => new PostgresIntrospector(k),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  };
};

const SPEND = 'ai:write:budgeted';
const USER = 42;
const OTHER_USER = 43;
const APP = 'apb_a';
const OTHER_APP = 'apb_b';
const KEY = 'sha:aaa|ai:write:budgeted';
const NEW_VERSION_KEY = 'sha:bbb|ai:write:budgeted';

const TABLE = `
  CREATE TABLE app_user_scope_grants (
    id text PRIMARY KEY,
    user_id int NOT NULL,
    app_block_id text NOT NULL,
    version text NOT NULL,
    granted_scopes text[] NOT NULL DEFAULT '{}',
    revoked_at timestamptz,
    revoked_scopes text[] NOT NULL DEFAULT '{}',
    publish_standing_version text,
    UNIQUE (user_id, app_block_id)
  );`;

async function grant(
  row: {
    userId?: number;
    appBlockId?: string;
    scopes?: string[];
    revokedScopes?: string[];
    revokedAt?: Date | null;
  } = {}
) {
  const userId = row.userId ?? USER;
  const appBlockId = row.appBlockId ?? APP;
  await pg.query(
    `INSERT INTO app_user_scope_grants
       (id, user_id, app_block_id, version, granted_scopes, revoked_at, revoked_scopes)
     VALUES ($1, $2, $3, '1', $4, $5, $6)`,
    [
      `g_${userId}_${appBlockId}`,
      userId,
      appBlockId,
      row.scopes ?? [SPEND],
      row.revokedAt ?? null,
      row.revokedScopes ?? [],
    ]
  );
}

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(TABLE);
  holder.kysely = new Kysely({ dialect: dialect(pg) });
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec('TRUNCATE app_user_scope_grants');
});

describe('publishing without asking — the opt-in', () => {
  it('opted in on this app and version: true', async () => {
    await grant();
    expect(await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY })).toBe(
      true
    );
    expect(await readPublishStanding(USER, APP, KEY)).toBe(true);
  });

  it('is per app: an opt-in on one app is never read for another', async () => {
    await grant();
    await grant({ appBlockId: OTHER_APP });
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    expect(await readPublishStanding(USER, OTHER_APP, KEY)).toBe(false);
  });

  it('is per viewer: one viewer’s opt-in is never read for another', async () => {
    await grant();
    await grant({ userId: OTHER_USER });
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    expect(await readPublishStanding(OTHER_USER, APP, KEY)).toBe(false);
  });

  it('lapses with a new approved version', async () => {
    await grant();
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    expect(await readPublishStanding(USER, APP, NEW_VERSION_KEY)).toBe(false);
  });

  const notLiveSpend: Array<[string, Parameters<typeof grant>[0]]> = [
    ['spending revoked', { revokedScopes: [SPEND] }],
    ['the whole grant revoked', { revokedAt: new Date() }],
    ['spending never granted', { scopes: ['user:read:self'] }],
  ];

  it.each(notLiveSpend)('cannot opt in when %s', async (_label, row) => {
    await grant(row);
    expect(await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY })).toBe(
      false
    );
  });

  it.each(notLiveSpend)('an opt-in already stored is not read when %s', async (_label, row) => {
    await grant(row);
    await pg.query(`UPDATE app_user_scope_grants SET publish_standing_version = $1`, [KEY]);
    expect(await readPublishStanding(USER, APP, KEY)).toBe(false);
  });

  it('the switch-off clears it, for that app only', async () => {
    await grant();
    await grant({ appBlockId: OTHER_APP });
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    await optInPublishStanding({ userId: USER, appBlockId: OTHER_APP, versionKey: KEY });
    expect((await listPublishStandingAppBlockIds(USER)).sort()).toEqual([APP, OTHER_APP]);
    expect(await optOutPublishStanding(USER, APP)).toBe(true);
    expect(await readPublishStanding(USER, APP, KEY)).toBe(false);
    expect(await readPublishStanding(USER, OTHER_APP, KEY)).toBe(true);
    expect(await listPublishStandingAppBlockIds(USER)).toEqual([OTHER_APP]);
    // A second switch-off changes nothing and says so, so nothing is recorded for it.
    expect(await optOutPublishStanding(USER, APP)).toBe(false);
  });

  it('the Activity list leaves out an opt-in a new version has lapsed', async () => {
    await grant();
    await grant({ appBlockId: OTHER_APP });
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    await optInPublishStanding({ userId: USER, appBlockId: OTHER_APP, versionKey: KEY });
    appVersion.set(APP, 'bbb');
    try {
      expect(await listPublishStandingAppBlockIds(USER)).toEqual([OTHER_APP]);
    } finally {
      appVersion.clear();
    }
  });

  it("one viewer's switch-off leaves another viewer's opt-in on the same app", async () => {
    await grant();
    await grant({ userId: OTHER_USER });
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    await optInPublishStanding({ userId: OTHER_USER, appBlockId: APP, versionKey: KEY });
    expect(await optOutPublishStanding(USER, APP)).toBe(true);
    expect(await readPublishStanding(OTHER_USER, APP, KEY)).toBe(true);
  });

  it('the Activity list leaves out an opt-in whose whole grant was revoked', async () => {
    await grant();
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    await pg.query(`UPDATE app_user_scope_grants SET revoked_at = now()`);
    expect(await listPublishStandingAppBlockIds(USER)).toEqual([]);
  });

  it('an uninstall clears every listed viewer of that app in one statement, and no other app', async () => {
    await grant();
    await grant({ userId: OTHER_USER });
    await grant({ appBlockId: OTHER_APP });
    for (const [userId, appBlockId] of [
      [USER, APP],
      [OTHER_USER, APP],
      [USER, OTHER_APP],
    ] as const)
      await optInPublishStanding({ userId, appBlockId, versionKey: KEY });
    await optOutPublishStandingForUsers([USER, OTHER_USER], APP);
    expect(await readPublishStanding(USER, APP, KEY)).toBe(false);
    expect(await readPublishStanding(OTHER_USER, APP, KEY)).toBe(false);
    expect(await readPublishStanding(USER, OTHER_APP, KEY)).toBe(true);
  });

  it('the Activity list leaves out an opt-in whose spend grant was revoked', async () => {
    await grant();
    await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY });
    await pg.query(`UPDATE app_user_scope_grants SET revoked_scopes = $1`, [[SPEND]]);
    expect(await listPublishStandingAppBlockIds(USER)).toEqual([]);
  });
});

describe('a database without the column', () => {
  beforeAll(async () => {
    await pg.exec('ALTER TABLE app_user_scope_grants DROP COLUMN publish_standing_version');
  });
  afterAll(async () => {
    await pg.exec('ALTER TABLE app_user_scope_grants ADD COLUMN publish_standing_version text');
  });

  it('reads every viewer as not opted in, and every other call is a quiet no-op', async () => {
    await grant();
    expect(await readPublishStanding(USER, APP, KEY)).toBe(false);
    expect(await optInPublishStanding({ userId: USER, appBlockId: APP, versionKey: KEY })).toBe(
      false
    );
    await expect(optOutPublishStanding(USER, APP)).resolves.toBe(false);
    expect(await listPublishStandingAppBlockIds(USER)).toEqual([]);
  });
});
